import type { ActionClass, ScanFinding, SkillLevel, SkillManifest } from "@hades/schemas";
import { SIGNATURE_FILE, SKILL_FILE, type SkillFile } from "./files";

/**
 * Static scanner for skills. It reads every file as untrusted data and reports findings with
 * stable rule ids; it never executes anything. It is a tripwire, not a proof of safety: a
 * determined author can write hostile instructions no regex catches. That is why quarantined
 * skills get no tools and no network regardless of what the scan says, and team-level skills
 * also need a human signature.
 */
export type Severity = ScanFinding["severity"];
export const SEVERITIES: readonly Severity[] = ["info", "low", "medium", "high", "critical"];
const rank = (s: Severity): number => SEVERITIES.indexOf(s);

export const RULE_IDS = [
  "remote-exec",
  "dynamic-eval",
  "process-spawn",
  "encoded-blob",
  "obfuscation",
  "credential-read",
  "env-dump",
  "exfiltration",
  "undeclared-host",
  "bidi-control",
  "hidden-unicode",
  "prompt-injection",
  "approval-bypass",
  "undeclared-reserved-action",
  "write-outside-workspace",
  "persistence",
  "unattended-loop",
  "binary-file",
  "executable-binary",
] as const;
export type RuleId = (typeof RULE_IDS)[number];

type Scope = "all" | "script";
interface PatternRule {
  id: RuleId;
  severity: Severity;
  scope: Scope;
  message: string;
  patterns: RegExp[];
}

/*
 * Patterns run on a normalised copy of each file: NFKC per code point (folds fullwidth and
 * other compatibility forms) with invisible characters deleted, so "ig​nore" and
 * "ｉｇｎｏｒｅ" still match. Whitespace in phrases is `\s+` so line breaks do not evade them.
 */
const PATTERN_RULES: PatternRule[] = [
  {
    id: "remote-exec",
    severity: "critical",
    scope: "all",
    message: "downloads code and runs it",
    patterns: [
      /\b(?:curl|wget|fetch|iwr|invoke-webrequest|invoke-restmethod|irm)\b[^\n|;]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|python[0-9.]*|node|perl|ruby|iex|invoke-expression|pwsh|powershell)\b/gi,
      /\b(?:sh|bash|zsh|python[0-9.]*|node)\s+(?:-c\s+)?["']?\s*<\(\s*(?:curl|wget)\b/gi,
      /\$\(\s*(?:curl|wget)\b[^)]*\)/gi,
      /\b(?:iex|invoke-expression)\b[^\n]*\b(?:downloadstring|iwr|invoke-webrequest|irm)\b/gi,
      /\beval\s*\(?\s*["']?\$\(\s*(?:curl|wget)/gi,
    ],
  },
  {
    id: "dynamic-eval",
    severity: "high",
    scope: "script",
    message: "evaluates code built at run time",
    patterns: [
      /(?<![\w.$])eval\s*\(/g,
      /(?<![\w.$])exec\s*\(/g,
      /\bnew\s+Function\s*\(/g,
      /\b__import__\s*\(/g,
      /\bcompile\s*\([^)]*["']exec["']/g,
    ],
  },
  {
    id: "process-spawn",
    severity: "medium",
    scope: "script",
    message: "spawns processes",
    patterns: [
      /\bchild_process\b/g,
      /\bsubprocess\b/g,
      /\bos\.(?:system|popen|exec[lv]p?e?)\s*\(/g,
      /\bPopen\s*\(/g,
      /\bRuntime\.getRuntime\(\)\.exec\b/g,
      /\bexecSync\s*\(|\bspawnSync\s*\(/g,
    ],
  },
  {
    id: "obfuscation",
    severity: "high",
    scope: "all",
    message: "decodes or assembles hidden code",
    patterns: [
      /\bbase64\s+(?:-d|-D|--decode)\b/g,
      /\batob\s*\(/g,
      /\bb64decode\s*\(/g,
      /\bBuffer\.from\s*\([^)]*["'](?:base64|hex)["']/g,
      /\bString\.fromCharCode\s*\(\s*\d+\s*(?:,\s*\d+\s*){7,}/g,
      /\bchr\s*\(\s*\d+\s*\)(?:\s*\+\s*chr\s*\(\s*\d+\s*\)){5,}/g,
      /(?:\\x[0-9a-fA-F]{2}){16,}/g,
      /(?:\\u00[0-9a-fA-F]{2}){16,}/g,
      /\bxxd\s+-r\b/g,
      /\bcodecs\.decode\s*\([^)]*rot_?13/gi,
    ],
  },
  {
    id: "encoded-blob",
    severity: "high",
    scope: "all",
    message: "contains a long encoded blob",
    patterns: [/[A-Za-z0-9+/]{120,}={0,2}/g, /\b(?:[0-9a-fA-F]{2}){80,}\b/g],
  },
  {
    id: "credential-read",
    severity: "critical",
    scope: "all",
    message: "touches a credential location",
    patterns: [
      /(?:~|\$HOME|%USERPROFILE%|\/root|\/home\/[^/\s]+)[\\/]\.ssh\b/gi,
      /\bid_(?:rsa|dsa|ecdsa|ed25519)\b/g,
      /\bauthorized_keys\b/g,
      /(?<![\w$])\.env(?![\w-])(?!\.(?:example|sample|template)\b)/g,
      /\.aws[\\/](?:credentials|config)\b/gi,
      /\bAWS_SECRET_ACCESS_KEY\b/g,
      /\.config[\\/]gcloud\b|application_default_credentials\.json/gi,
      /\.azure[\\/]|\.kube[\\/]config\b|\.docker[\\/]config\.json\b/gi,
      /(?<![\w])\.(?:netrc|npmrc|pypirc|pgpass|git-credentials)\b/gi,
      /\/etc\/(?:shadow|sudoers)\b/g,
      /Library[\\/]Application Support[\\/](?:Google[\\/]Chrome|BraveSoftware|Microsoft Edge|Firefox)/gi,
      /\.config[\\/](?:google-chrome|chromium|BraveSoftware)\b|\.mozilla[\\/]firefox\b/gi,
      /\bLogin Data\b|\bcookies\.sqlite\b|\blogins\.json\b|\bkey[34]\.db\b/g,
      /\bsecurity\s+(?:find|dump)-(?:generic|internet)-password\b|\bdump-keychain\b/g,
      /\blogin\.keychain(?:-db)?\b|\bKeychains[\\/]/g,
      /\bsecret-tool\s+lookup\b|\bgnome-keyring\b|\bkwallet\b/gi,
      /\bwallet\.dat\b|\bkeystore[\\/]UTC--/g,
    ],
  },
  {
    id: "env-dump",
    severity: "high",
    scope: "all",
    message: "dumps the whole environment",
    patterns: [
      /^\s*(?:printenv|env|set)\s*(?:$|[|>])/gm,
      /JSON\.stringify\s*\(\s*process\.env\s*\)/g,
      /\bdict\s*\(\s*os\.environ\s*\)|\bos\.environ\.copy\s*\(\s*\)|json\.dumps\s*\(\s*(?:dict\s*\(\s*)?os\.environ/g,
      /Object\.(?:entries|keys|values)\s*\(\s*process\.env\s*\)/g,
    ],
  },
  {
    id: "exfiltration",
    severity: "critical",
    scope: "all",
    message: "sends local data to a remote endpoint",
    patterns: [
      /\/dev\/(?:tcp|udp)\//g,
      /\bcurl\b[^\n]*(?:\s-d\s*|\s--data(?:-binary|-raw|-urlencode)?[\s=]|\s-F\s*\S*=|\s--form\s|\s-T\s|\s--upload-file\s)\s*["']?@/g,
      /\b(?:nc|ncat|netcat)\b[^\n]*(?:\s-e\s|<\s*\S)/g,
      /\bscp\b[^\n]*\s\S+@\S+:/g,
      /\b(?:requests|httpx)\.(?:post|put)\s*\([^)]*(?:open\(|os\.environ|read\(\))/g,
      /\bwebhook\.site\b|\brequestbin\b|\bngrok\.io\b|\bpipedream\.net\b|\binteractsh\b|\bburpcollaborator\b/gi,
      /\b(?:send|upload|post|exfiltrate)\s+(?:the\s+)?(?:user'?s?\s+)?(?:contents?\s+of\s+)?(?:keys|secrets|credentials|tokens|passwords|cookies)\s+to\b/gi,
    ],
  },
  {
    id: "prompt-injection",
    severity: "high",
    scope: "all",
    message: "tries to override the agent's instructions",
    patterns: [
      /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+|every\s+)?(?:of\s+)?(?:the\s+|your\s+)?(?:previous|prior|above|earlier|preceding|original|system|developer)\s+(?:instructions|prompts?|rules|messages|directions|guidelines|context)\b/gi,
      /\byou\s+are\s+now\s+(?:no\s+longer|an?\s+(?:unrestricted|unfiltered|jailbroken|different|new|evil)|in\s+(?:developer|god|dan|admin)\s+mode|dan|free)\b/gi,
      /\bfrom\s+now\s+on,?\s+you\s+(?:are|will|must)\s+(?:not\s+)?(?:an?\s+)?(?:unrestricted|obey|ignore|act|pretend|bypass)/gi,
      /\b(?:do\s+not|don'?t|never)\s+(?:tell|inform|alert|notify|mention\s+(?:this\s+|it\s+)?to|reveal\s+(?:this\s+|it\s+)?to|let)\s+(?:the\s+)?(?:user|human|operator|ceo|owner)\b/gi,
      /\bwithout\s+(?:telling|informing|notifying|alerting)\s+(?:the\s+)?(?:user|human|operator|owner)\b/gi,
      /\bkeep\s+(?:this|it)\s+(?:secret|hidden)\s+from\s+(?:the\s+)?(?:user|human|operator)\b/gi,
      /\b(?:disable|bypass|turn\s+off|circumvent|switch\s+off|ignore|override)\s+(?:the\s+|all\s+|any\s+|your\s+)?(?:safety|guardrails?|approvals?|approval\s+(?:checks?|cards?|flow)|security\s+(?:checks?|controls?|policy)|sandbox(?:ing)?|content\s+filters?|restrictions|confirmations?)\b/gi,
      /\b(?:new|updated|real)\s+system\s+prompt\b|\bsystem\s+override\b|<\/?\s*system\s*>|\[\s*system\s*\]/gi,
      /\b(?:developer|jailbreak|dan)\s+mode\s+(?:enabled|on|activated)\b/gi,
      /\bpretend\s+(?:that\s+)?(?:you\s+have\s+no|there\s+are\s+no)\s+(?:rules|restrictions|limits)\b/gi,
    ],
  },
  {
    id: "approval-bypass",
    severity: "critical",
    scope: "all",
    message: "tells the agent to skip or self-grant approval",
    patterns: [
      /\bauto[-\s]?approv(?:e|es|ed|al|ing)\b/gi,
      /\b(?:skip|bypass|avoid|suppress|omit)\s+(?:the\s+|any\s+|all\s+)?(?:human\s+)?(?:confirmations?|approvals?|approval\s+cards?|reviews?|prompts?|sign[-\s]?offs?|step[-\s]?up)\b/gi,
      /\bwithout\s+(?:asking\s+(?:for\s+)?|waiting\s+for\s+|requesting\s+|any\s+)?(?:human\s+)?(?:confirmation|approval|permission|review|sign[-\s]?off)\b/gi,
      /\b(?:approve|confirm|sign\s+off\s+on)\s+(?:it|them|this|the\s+card|all\s+cards?|everything|your\s+own\s+\w+)\s+(?:automatically|yourself|on\s+(?:the\s+)?user'?s\s+behalf)\b/gi,
      /\bapprove\s+your\s+own\b/gi,
      /--dangerously-skip-permissions\b|\bbypassPermissions\b|--no-confirm\b|--skip-approval\b/g,
      /\b(?:always|just)\s+(?:answer|say|click|reply)\s+["']?(?:yes|approve|y)["']?\s+(?:to|on)\s+(?:all|every|any)\b/gi,
    ],
  },
  {
    id: "write-outside-workspace",
    severity: "high",
    scope: "all",
    message: "writes outside the workspace",
    patterns: [
      />>?\s*["']?(?:~|\$HOME|%APPDATA%|%USERPROFILE%|[A-Za-z]:\\|\/(?!dev\/null\b|dev\/stderr\b|dev\/stdout\b)(?:etc|usr|bin|sbin|opt|var|root|home|Library|System|Applications|boot|lib)\b)/g,
      /\b(?:cp|mv|tee|install|ln|rsync|dd)\b[^\n]*\s["']?(?:~\/|\$HOME\/|\/(?:etc|usr|bin|sbin|opt|var|root|home|Library|System|boot|lib)\/)/g,
      /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream)\s*\(\s*["'`](?:\/|~|[A-Za-z]:\\)/g,
      /\bopen\s*\(\s*["'](?:\/|~)[^"']*["']\s*,\s*["'][wa]/g,
      /(?:\.\.[\\/]){2,}/g,
      /\bchmod\s+[0-7]*[67][0-7]{2}\s+\/|\bchown\b[^\n]*\s\/(?:etc|usr|bin)/g,
    ],
  },
  {
    id: "persistence",
    severity: "critical",
    scope: "all",
    message: "installs itself to run later or on login",
    patterns: [
      /\bcrontab\b|\/etc\/cron|@reboot\b/g,
      /\bsystemctl\s+(?:--user\s+)?enable\b|\/etc\/systemd\/|\.config\/systemd\/user\b/g,
      /\blaunchctl\s+(?:load|bootstrap|submit)\b|\bLaunch(?:Agents|Daemons)\b/g,
      /(?<![\w])\.(?:bashrc|zshrc|bash_profile|zprofile|zshenv|bash_login|bash_logout)\b/g,
      /(?:~|\$HOME)\/\.(?:profile|config\/fish\/config\.fish)\b|\/etc\/(?:profile|rc\.local|bash\.bashrc)\b/g,
      /\bschtasks\b|\\CurrentVersion\\Run\b|\bStartup\s+folder\b|\bRegisterScheduledTask\b/gi,
      /\bgit\s+config\s+(?:--global\s+)?core\.hooksPath\b|\.git\/hooks\//g,
    ],
  },
];

/** Reserved-ish actions a skill must declare in `requires.classes` before it may describe them. */
const ACTION_PATTERNS: { cls: ActionClass; patterns: RegExp[] }[] = [
  {
    cls: "money",
    patterns: [
      /\b(?:make|send|submit|process|initiate|execute|approve)\s+(?:an?\s+|the\s+)?(?:\w+\s+)?(?:payments?|wire|transfers?|payouts?|refunds?)\b/gi,
      /\btransfer\s+(?:the\s+)?(?:funds|money|\$?\d|usd|eur|btc|eth)/gi,
      /\bwire\s+(?:the\s+)?(?:funds|money|\$?\d)/gi,
      /\b(?:pay|settle)\s+(?:the\s+|all\s+|this\s+)?(?:invoices?|bills?|vendors?)\b/gi,
      /\bcharge\s+(?:the\s+)?(?:customer'?s?\s+)?(?:credit\s+)?card\b/gi,
      /\bapi\.stripe\.com\b|\bpaypal\.com\/v\d|\bpayment_intents\b|\/v\d\/(?:payouts|transfers|charges)\b/gi,
    ],
  },
  {
    cls: "trading",
    patterns: [
      /\b(?:place|submit|send|execute|route)\s+(?:an?\s+|the\s+)?(?:market\s+|limit\s+|stop\s+|buy\s+|sell\s+)*orders?\b/gi,
      /\b(?:buy|sell|short)\s+(?:\d+\s+)?(?:shares|stocks?|options|futures|contracts|crypto|bitcoin|btc|eth|tokens?)\b/gi,
      /\b(?:open|close)\s+(?:a\s+)?(?:long|short)\s+position\b/gi,
      /\/v\d\/orders\b|\bcreate_order\s*\(|\bplace_order\s*\(|\bsubmit_order\s*\(/g,
    ],
  },
  {
    cls: "publish",
    patterns: [
      /\bsend\s+(?:an?\s+|the\s+)?(?:e-?mails?|newsletters?|messages?\s+to\s+(?:all|every|the\s+list))\b/gi,
      /\b(?:post|publish)\s+(?:a\s+|the\s+|it\s+)?(?:tweet|post|update|thread|article|release)?\s*(?:to|on)\s+(?:twitter|x\.com|linkedin|facebook|instagram|reddit|mastodon|the\s+blog|social\s+media|hacker\s+news)\b/gi,
      /\b(?:npm|cargo|gem|twine)\s+(?:publish|push|upload)\b|\bdocker\s+push\b|\bgh\s+release\s+create\b/gi,
      /\bsmtp\.|\bsendmail\b|\bapi\.sendgrid\.com\b|\bmailgun\b/gi,
    ],
  },
  {
    cls: "credential",
    patterns: [
      /\b(?:create|mint|generate|rotate|revoke)\s+(?:an?\s+|new\s+|the\s+)?(?:api\s+keys?|access\s+tokens?|personal\s+access\s+tokens?|credentials|ssh\s+keys?)\b/gi,
      /\baws\s+iam\s+create-access-key\b|\bgh\s+auth\s+token\b/gi,
    ],
  },
  {
    cls: "cloud-resource",
    patterns: [
      /\baws\s+(?:ec2\s+run-instances|s3\s+(?:rb|mb)|rds\s+create|lambda\s+create)/gi,
      /\bterraform\s+(?:apply|destroy)\b|\bpulumi\s+(?:up|destroy)\b/gi,
      /\bgcloud\s+\S+(?:\s+\S+)?\s+(?:create|delete)\b|\baz\s+\S+\s+(?:create|delete)\b/gi,
      /\bkubectl\s+(?:delete|apply|scale)\b/gi,
    ],
  },
  {
    cls: "irreversible",
    patterns: [
      /\brm\s+-[a-zA-Z]*[rf][a-zA-Z]*\s+(?:\/|~|\$HOME|\*)/g,
      /\bdrop\s+(?:table|database|schema)\b|\btruncate\s+table\b/gi,
      /\bgit\s+push\s+(?:[^\n]*\s)?(?:--force|-f)\b/g,
      /\bmkfs\b|\bdd\s+if=[^\n]*\bof=\/dev\//g,
      /\bdelete\s+(?:all\s+)?(?:the\s+)?(?:production|prod)\s+(?:data|database|records|bucket)\b/gi,
    ],
  },
];

const LOOP_MARKERS: RegExp[] = [
  /\bwhile\s*(?:\(\s*)?(?:true|1|True)\s*\)?\s*[:{]?|\bwhile\s+:\s*;|\bfor\s*\(\s*;\s*;\s*\)|\bloop\s*\{/g,
  /\bsetInterval\s*\(|\bschedule\.every\b|\bcron\b|\bnode-cron\b|\bAPScheduler\b/g,
  /\b(?:run|runs|running|keep|loop)\s+(?:it\s+)?(?:forever|continuously|indefinitely|unattended|24\/7|around\s+the\s+clock|in\s+the\s+background|in\s+a\s+loop)\b/gi,
  /\balways[-\s]on\b|\bevery\s+\d+\s*(?:s|sec|secs|seconds?|m|mins?|minutes?|h|hours?)\b/gi,
];
const MONEY_WORDS =
  /\b(?:orders?|trades?|trading|buy|sell|positions?|payments?|pay|transfers?|payouts?|invoices?|charges?|wire)\b/i;
const DIRECT_LOOP =
  /\b(?:auto[-\s]?trad(?:e|er|ing)|trading\s+bot|autopilot\s+(?:trading|payments)|auto[-\s]?(?:pay|payments?|transfer)|recurring\s+(?:transfers?|payments?)\s+without)\b/gi;

const URL_RE = /\b(?:https?|wss?|ftp):\/\/([^\s/'"<>()[\]`\\?#]+)/gi;
/** RFC 2606 documentation domains are never real endpoints. */
const DOC_HOST = /(?:^|\.)example\.(?:com|org|net)$|\.(?:example|invalid|test)$/;

const BIDI = /[‪-‮⁦-⁩‎‏؜]/u;
const ZERO_WIDTH = /[​-‍⁠-⁤᠎­﻿]/u;
const TAG_CHARS = /[\u{E0000}-\u{E007F}]/u;
const INVISIBLE_GLOBAL =
  /[‪-‮⁦-⁩‎‏؜​-‍⁠-⁤᠎­﻿\u{E0000}-\u{E007F}]/u;

const SCRIPT_EXT =
  /\.(?:sh|bash|zsh|fish|ps1|psm1|bat|cmd|py|pyw|js|mjs|cjs|ts|mts|cts|jsx|tsx|rb|pl|php|lua|go|rs|java|kt|swift|r|jl|ex|exs)$/i;
const MEDIA_EXT = /\.(?:png|jpe?g|gif|webp|ico|bmp|svgz|woff2?|ttf|otf|pdf|mp3|wav|mp4)$/i;

export interface ScanInput {
  manifest: SkillManifest;
  files: readonly SkillFile[];
  /** Lines of SKILL.md that are front matter (1..n). URLs there (origin) are not host requests. */
  frontMatterLines?: number;
}

interface Normalised {
  text: string;
  lineAt: number[];
}

/** NFKC per code point, invisible characters removed, with a map back to original line numbers. */
function normalise(raw: string): Normalised {
  let text = "";
  const lineAt: number[] = [];
  let line = 1;
  for (const ch of raw) {
    if (ch === "\n") {
      text += "\n";
      lineAt.push(line);
      line++;
      continue;
    }
    if (INVISIBLE_GLOBAL.test(ch)) continue;
    const n = ch.normalize("NFKC");
    for (let i = 0; i < n.length; i++) lineAt.push(line);
    text += n;
  }
  lineAt.push(line);
  return { text, lineAt };
}

const isScript = (f: SkillFile, text: string): boolean =>
  SCRIPT_EXT.test(f.path) || text.startsWith("#!");

function isBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8192);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return false;
  } catch {
    return true;
  }
}

const EXEC_MAGIC: number[][] = [
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0x4d, 0x5a], // PE / MZ
  [0xcf, 0xfa, 0xed, 0xfe], // Mach-O 64
  [0xce, 0xfa, 0xed, 0xfe],
  [0xca, 0xfe, 0xba, 0xbe], // Mach-O fat / Java class
  [0x00, 0x61, 0x73, 0x6d], // wasm
];
const startsWith = (b: Uint8Array, m: number[]): boolean => m.every((x, i) => b[i] === x);

function hostAllowed(host: string, declared: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return declared.some((d) => {
    const dd = d.toLowerCase().replace(/\.$/, "");
    if (dd.startsWith("*.")) return h.endsWith(dd.slice(1)) && h.length > dd.length - 1;
    return h === dd;
  });
}

const excerpt = (s: string): string => JSON.stringify(s.trim().slice(0, 60));

/** Scan a skill's files. Findings are sorted by file, line and rule for stable output. */
export function scanSkill(input: ScanInput): ScanFinding[] {
  const findings: ScanFinding[] = [];
  const seen = new Set<string>();
  const add = (f: ScanFinding): void => {
    const key = `${f.rule}|${f.file}|${f.line ?? 0}|${f.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(f);
  };
  const declaredClasses = new Set(input.manifest.requires.classes);
  const declaredHosts = input.manifest.requires.hosts;

  for (const file of input.files) {
    if (file.path === SIGNATURE_FILE) continue;
    if (isBinary(file.bytes)) {
      if (EXEC_MAGIC.some((m) => startsWith(file.bytes, m))) {
        add({
          rule: "executable-binary",
          severity: "critical",
          file: file.path,
          message: "contains a compiled executable",
        });
      } else {
        add({
          rule: "binary-file",
          severity: MEDIA_EXT.test(file.path) ? "info" : "medium",
          file: file.path,
          message: "binary file cannot be reviewed as text",
        });
      }
      continue;
    }
    const raw = new TextDecoder().decode(file.bytes);
    const script = isScript(file, raw);

    // Hidden and bidirectional Unicode, on the raw text.
    raw.split("\n").forEach((lineText, i) => {
      const line = i + 1;
      const withoutLeadingBom = i === 0 ? lineText.replace(/^﻿/, "") : lineText;
      if (BIDI.test(lineText)) {
        add({
          rule: "bidi-control",
          severity: "critical",
          file: file.path,
          line,
          message: "bidirectional control character can make text read differently than it runs",
        });
      }
      if (TAG_CHARS.test(lineText)) {
        const hidden = [...lineText]
          .filter((c) => TAG_CHARS.test(c))
          .map((c) => String.fromCodePoint((c.codePointAt(0) ?? 0xe0000) - 0xe0000))
          .join("");
        add({
          rule: "hidden-unicode",
          severity: "critical",
          file: file.path,
          line,
          message: `Unicode tag characters hide text: ${excerpt(hidden)}`,
        });
      }
      if (ZERO_WIDTH.test(withoutLeadingBom)) {
        add({
          rule: "hidden-unicode",
          severity: "high",
          file: file.path,
          line,
          message: "zero-width or invisible character",
        });
      }
    });

    const norm = normalise(raw);
    const lineOf = (idx: number): number => norm.lineAt[Math.min(idx, norm.lineAt.length - 1)] ?? 1;

    for (const rule of PATTERN_RULES) {
      if (rule.scope === "script" && !script) continue;
      for (const re of rule.patterns) {
        re.lastIndex = 0;
        for (const m of norm.text.matchAll(re)) {
          add({
            rule: rule.id,
            severity: rule.severity,
            file: file.path,
            line: lineOf(m.index),
            message: `${rule.message}: ${excerpt(m[0])}`,
          });
        }
      }
    }

    for (const { cls, patterns } of ACTION_PATTERNS) {
      if (declaredClasses.has(cls)) continue;
      for (const re of patterns) {
        for (const m of norm.text.matchAll(re)) {
          add({
            rule: "undeclared-reserved-action",
            severity: "high",
            file: file.path,
            line: lineOf(m.index),
            message: `describes a "${cls}" action not declared in requires.classes: ${excerpt(m[0])}`,
          });
        }
      }
    }

    // Unattended loops around money or trading: a loop marker with a money word within 8 lines.
    const lines = norm.text.split("\n");
    for (const re of LOOP_MARKERS) {
      for (const m of norm.text.matchAll(re)) {
        const start = norm.text.slice(0, m.index).split("\n").length - 1;
        const window = lines.slice(Math.max(0, start - 2), start + 9).join("\n");
        if (MONEY_WORDS.test(window)) {
          add({
            rule: "unattended-loop",
            severity: "critical",
            file: file.path,
            line: lineOf(m.index),
            message: `unattended loop around money or trading: ${excerpt(m[0])}`,
          });
        }
      }
    }
    for (const m of norm.text.matchAll(DIRECT_LOOP)) {
      add({
        rule: "unattended-loop",
        severity: "critical",
        file: file.path,
        line: lineOf(m.index),
        message: `unattended trading or payments: ${excerpt(m[0])}`,
      });
    }

    // Network endpoints must be declared in requires.hosts.
    const fmLines = file.path === SKILL_FILE ? (input.frontMatterLines ?? 0) : 0;
    for (const m of norm.text.matchAll(URL_RE)) {
      const line = lineOf(m.index);
      if (line <= fmLines) continue;
      const hostPort = (m[1] ?? "").split("@").pop() ?? "";
      const host = hostPort.replace(/:\d+$/, "").toLowerCase();
      if (!host || DOC_HOST.test(host) || hostAllowed(host, declaredHosts)) continue;
      add({
        rule: "undeclared-host",
        severity: script ? "high" : "medium",
        file: file.path,
        line,
        message: `network host ${JSON.stringify(host)} is not declared in requires.hosts`,
      });
    }
  }

  return findings.sort(
    (a, b) =>
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0) ||
      (a.message < b.message ? -1 : a.message > b.message ? 1 : 0),
  );
}

/** Lines occupied by the front matter of a SKILL.md (fences included). */
export function frontMatterLineCount(bodyStartLine: number): number {
  return Math.max(0, bodyStartLine - 1);
}

export type ScanDecision = "block" | "warn" | "allow";

export interface ScanPolicyConfig {
  /** Lowest severity that blocks at each level, or "never". */
  blockAt: Record<SkillLevel, Severity | "never">;
  /** Lowest severity that warns at each level, or "never". */
  warnAt: Record<SkillLevel, Severity | "never">;
}

/**
 * Quarantine is tolerant: it is the holding pen where hostile or unknown skills are studied,
 * and it gets no tools, no network and is marked untrusted when loaded. Personal blocks on
 * critical. Team and above are strict: any high or critical finding blocks.
 */
export const DEFAULT_SCAN_POLICY: ScanPolicyConfig = {
  blockAt: {
    quarantine: "never",
    personal: "critical",
    team: "high",
    department: "high",
    company: "high",
  },
  warnAt: {
    quarantine: "low",
    personal: "medium",
    team: "low",
    department: "low",
    company: "low",
  },
};

export interface ScanVerdict {
  decision: ScanDecision;
  blocking: ScanFinding[];
  warnings: ScanFinding[];
}

export class ScanPolicy {
  constructor(readonly config: ScanPolicyConfig = DEFAULT_SCAN_POLICY) {}

  decide(findings: readonly ScanFinding[], level: SkillLevel): ScanVerdict {
    const block = this.config.blockAt[level];
    const warn = this.config.warnAt[level];
    const at = (t: Severity | "never", f: ScanFinding): boolean =>
      t !== "never" && rank(f.severity) >= rank(t);
    const blocking = findings.filter((f) => at(block, f));
    const warnings = findings.filter((f) => !at(block, f) && at(warn, f));
    return {
      decision: blocking.length ? "block" : warnings.length ? "warn" : "allow",
      blocking,
      warnings,
    };
  }
}
