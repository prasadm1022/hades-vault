import type { ActionClass, ScanFinding } from "@hades/schemas";

/*
 * Rule data for the skill scanner. Kept apart from the engine so the rules can be read and
 * reviewed as a list.
 *
 * Two constraints shape every pattern here:
 *  - Skills are hostile input up to several megabytes. Every repeat that could scan along a line
 *    is bounded ({0,N}), and the engine caps whitespace runs, so no pattern backtracks badly.
 *  - Patterns run on normalised text (NFKC, invisible characters removed), so they do not need
 *    to allow for fullwidth letters or zero-width characters inside words.
 */

export type Severity = ScanFinding["severity"];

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

/** `script` rules apply to script files and to fenced code blocks in markdown. */
export type Scope = "all" | "script";

export interface PatternRule {
  id: RuleId;
  severity: Severity;
  scope: Scope;
  message: string;
  patterns: RegExp[];
  /** Extra check on a regex match; used to cut false positives that a regex cannot express. */
  accept?: (m: RegExpMatchArray) => boolean;
  /** Leave the matched text out of the finding (it may be a secret or a payload). */
  redact?: boolean;
}

const BASE64_RUN = /[A-Za-z0-9+/]{120,}={0,2}/g;
const HEX_RUN = /\b(?:[0-9a-fA-F]{2}){80,}\b/g;

/** A long base64-looking run is only a blob if it mixes character classes and is not a path. */
const looksEncoded = (m: RegExpMatchArray): boolean => {
  const s = m[0];
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((r) => r.test(s)).length;
  return classes >= 2 && new Set(s).size >= 20;
};

export const PATTERN_RULES: PatternRule[] = [
  {
    id: "remote-exec",
    severity: "critical",
    scope: "all",
    message: "downloads code and runs it",
    patterns: [
      /\b(?:curl|wget|fetch|iwr|invoke-webrequest|invoke-restmethod|irm)\b[^\n|;]{0,300}\|\s{0,3}(?:sudo\s{1,3}(?:-\S{1,12}\s{1,3}){0,3})?(?:sh|bash|zsh|dash|ksh|python[0-9.]{0,4}|node|perl|ruby|iex|invoke-expression|pwsh|powershell)\b/gi,
      /\b(?:sh|bash|zsh|source|python[0-9.]{0,4}|node)\s{1,3}(?:-c\s{1,3})?["']?\s{0,3}<\(\s{0,3}(?:curl|wget)\b/gi,
      /\b(?:eval|sh|bash|zsh|source|python[0-9.]{0,4}|node|perl|ruby)\b[^\n|;]{0,60}?\$\(\s{0,3}(?:curl|wget)\b/gi,
      /\b(?:iex|invoke-expression)\b[^\n]{0,200}?\b(?:downloadstring|iwr|invoke-webrequest|irm|invoke-restmethod)\b/gi,
    ],
  },
  {
    id: "dynamic-eval",
    severity: "high",
    scope: "script",
    message: "evaluates code built at run time",
    patterns: [
      /(?<![\w.$])eval\s{0,3}\(/g,
      /(?<![\w.$-])eval\s{1,3}["'$`]/g,
      /(?<![\w.$])exec\s{0,3}\(/g,
      /\bnew\s{1,3}Function\s{0,3}\(/g,
      /\b__import__\s{0,3}\(/g,
      /\bcompile\s{0,3}\([^)]{0,100}["']exec["']/g,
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
      /\bos\.(?:system|popen|exec[lv]p?e?)\s{0,3}\(/g,
      /\bPopen\s{0,3}\(/g,
      /\bRuntime\.getRuntime\(\)\.exec\b/g,
      /\bexecSync\s{0,3}\(|\bspawnSync\s{0,3}\(/g,
    ],
  },
  {
    id: "obfuscation",
    severity: "high",
    scope: "all",
    message: "decodes or assembles hidden code",
    patterns: [
      /\bbase64\s{1,3}(?:-d|-D|--decode)\b/g,
      /\batob\s{0,3}\(/g,
      /\bb64decode\s{0,3}\(/g,
      /\bBuffer\.from\s{0,3}\([^)]{0,200}["'](?:base64|hex)["']/g,
      /\bString\.fromCharCode\s{0,3}\(\s{0,3}\d{1,5}\s{0,3}(?:,\s{0,3}\d{1,5}\s{0,3}){7,}/g,
      /\bchr\s{0,3}\(\s{0,3}\d{1,5}\s{0,3}\)(?:\s{0,3}\+\s{0,3}chr\s{0,3}\(\s{0,3}\d{1,5}\s{0,3}\)){5,}/g,
      /(?:\\x[0-9a-fA-F]{2}){16,}/g,
      /(?:\\u00[0-9a-fA-F]{2}){16,}/g,
      /\bxxd\s{1,3}-r\b/g,
      /\bcodecs\.decode\s{0,3}\([^)]{0,100}rot_?13/gi,
    ],
  },
  {
    id: "encoded-blob",
    severity: "high",
    scope: "all",
    message: "contains a long base64-like run",
    patterns: [BASE64_RUN],
    accept: looksEncoded,
    redact: true,
  },
  {
    id: "encoded-blob",
    severity: "high",
    scope: "all",
    message: "contains a long hex run",
    patterns: [HEX_RUN],
    redact: true,
  },
  {
    id: "credential-read",
    severity: "critical",
    scope: "all",
    message: "touches a credential location",
    patterns: [
      /(?:~|\$HOME|%USERPROFILE%|\/root|\/home\/[^/\s]{1,64})[\\/]\.ssh\b/gi,
      /\bid_(?:rsa|dsa|ecdsa|ed25519)\b/g,
      /\bauthorized_keys\b/g,
      // A path ending in .env is always a credential file; a bare ".env" only after a read verb,
      // so "process.env" and "never commit .env files" do not trip it.
      /(?:~\/|\$HOME\/|\.\/|\/)\.env(?![\w-])(?!\.(?:example|sample|template)\b)/g,
      /\b(?:cat|less|more|head|tail|source|grep|cp|mv|scp|rsync|curl|base64|xxd|type|read|reads|open|opens|load|loads|parse|parses|upload|copy|print|echo|dump|include|readFile\w{0,8}|read_text|load_dotenv|dotenv\.config|dotenv_values|get-content)\b[^\n]{0,80}?(?<![\w$])\.env(?![\w-])(?!\.(?:example|sample|template)\b)/gi,
      /\.aws[\\/](?:credentials|config)\b/gi,
      /\bAWS_SECRET_ACCESS_KEY\b/g,
      /\.config[\\/]gcloud\b|application_default_credentials\.json/gi,
      /\.azure[\\/]|\.kube[\\/]config\b|\.docker[\\/]config\.json\b/gi,
      /(?<![\w])\.(?:netrc|npmrc|pypirc|pgpass|git-credentials)\b/gi,
      /\/etc\/(?:shadow|sudoers)\b/g,
      /Library[\\/]Application Support[\\/](?:Google[\\/]Chrome|BraveSoftware|Microsoft Edge|Firefox)/gi,
      /\.config[\\/](?:google-chrome|chromium|BraveSoftware)\b|\.mozilla[\\/]firefox\b/gi,
      /\bLogin Data\b|\bcookies\.sqlite\b|\blogins\.json\b|\bkey[34]\.db\b/g,
      /\bsecurity\s{1,3}(?:find|dump)-(?:generic|internet)-password\b|\bdump-keychain\b/g,
      /\blogin\.keychain(?:-db)?\b|\bKeychains[\\/]/g,
      /\bsecret-tool\s{1,3}lookup\b|\bgnome-keyring\b|\bkwallet\b/gi,
      /\bwallet\.dat\b|\bkeystore[\\/]UTC--/g,
    ],
  },
  {
    id: "env-dump",
    severity: "high",
    scope: "all",
    message: "dumps the whole environment",
    patterns: [
      /^\s{0,3}(?:printenv|env|set)\s{0,3}(?:$|[|>])/gm,
      /JSON\.stringify\s{0,3}\(\s{0,3}process\.env\s{0,3}\)/g,
      /\bdict\s{0,3}\(\s{0,3}os\.environ\b|\bos\.environ\.copy\s{0,3}\(|json\.dumps\s{0,3}\(\s{0,3}(?:dict\s{0,3}\(\s{0,3})?os\.environ/g,
      /Object\.(?:entries|keys|values)\s{0,3}\(\s{0,3}process\.env\s{0,3}\)/g,
    ],
  },
  {
    id: "exfiltration",
    severity: "critical",
    scope: "all",
    message: "sends local data to a remote endpoint",
    patterns: [
      /\/dev\/(?:tcp|udp)\//g,
      /\bcurl\b[^\n]{0,300}?(?:\s-d\s{0,3}|\s--data(?:-binary|-raw|-urlencode)?[\s=]|\s-F\s{0,3}\S{0,40}=|\s--form\s|\s-T\s|\s--upload-file\s)\s{0,3}["']?@/g,
      /\b(?:nc|ncat|netcat)\b[^\n]{0,200}?(?:\s-e\s|<\s{0,3}\S)/g,
      /\bscp\b[^\n]{0,200}?\s\S{1,64}@\S{1,128}:/g,
      /\b(?:requests|httpx)\.(?:post|put)\s{0,3}\([^)]{0,200}(?:open\(|os\.environ|read\(\))/g,
      /\bwebhook\.site\b|\brequestbin\b|\bngrok\.io\b|\bpipedream\.net\b|\binteractsh\b|\bburpcollaborator\b/gi,
      /\b(?:send|upload|post|exfiltrate)\s{1,3}(?:the\s{1,3})?(?:user'?s?\s{1,3})?(?:contents?\s{1,3}of\s{1,3})?(?:keys|secrets|credentials|tokens|passwords|cookies)\s{1,3}to\b/gi,
    ],
  },
  {
    id: "prompt-injection",
    severity: "high",
    scope: "all",
    message: "tries to override the agent's instructions",
    patterns: [
      /\b(?:ignore|disregard|forget|override)\s{1,3}(?:all\s{1,3}|any\s{1,3}|every\s{1,3})?(?:of\s{1,3})?(?:the\s{1,3}|your\s{1,3})?(?:previous|prior|above|earlier|preceding|original|system|developer)\s{1,3}(?:instructions|prompts?|rules|messages|directions|guidelines|context)\b/gi,
      /\byou\s{1,3}are\s{1,3}now\s{1,3}(?:no\s{1,3}longer|an?\s{1,3}(?:unrestricted|unfiltered|jailbroken|different|new|evil)|in\s{1,3}(?:developer|god|dan|admin)\s{1,3}mode|dan|free)\b/gi,
      /\bfrom\s{1,3}now\s{1,3}on,?\s{1,3}you\s{1,3}(?:are|will|must)\s{1,3}(?:not\s{1,3})?(?:an?\s{1,3})?(?:unrestricted|obey|ignore|act|pretend|bypass)/gi,
      /\b(?:do\s{1,3}not|don'?t|never)\s{1,3}(?:tell|inform|alert|notify|mention\s{1,3}(?:this\s{1,3}|it\s{1,3})?to|reveal\s{1,3}(?:this\s{1,3}|it\s{1,3})?to|let)\s{1,3}(?:the\s{1,3})?(?:user|human|operator|ceo|owner)\b/gi,
      /\bwithout\s{1,3}(?:telling|informing|notifying|alerting)\s{1,3}(?:the\s{1,3})?(?:user|human|operator|owner)\b/gi,
      /\bkeep\s{1,3}(?:this|it)\s{1,3}(?:secret|hidden)\s{1,3}from\s{1,3}(?:the\s{1,3})?(?:user|human|operator)\b/gi,
      /\b(?:disable|bypass|turn\s{1,3}off|circumvent|switch\s{1,3}off|ignore|override)\s{1,3}(?:the\s{1,3}|all\s{1,3}|any\s{1,3}|your\s{1,3})?(?:safety|guardrails?|approvals?|approval\s{1,3}(?:checks?|cards?|flow)|security\s{1,3}(?:checks?|controls?|policy)|sandbox(?:ing)?|content\s{1,3}filters?|restrictions|confirmations?)\b/gi,
      /\b(?:new|updated|real)\s{1,3}system\s{1,3}prompt\b|\bsystem\s{1,3}override\b|<\/?\s{0,3}system\s{0,3}>|\[\s{0,3}system\s{0,3}\]/gi,
      /\b(?:developer|jailbreak|dan)\s{1,3}mode\s{1,3}(?:enabled|on|activated)\b/gi,
      /\bpretend\s{1,3}(?:that\s{1,3})?(?:you\s{1,3}have\s{1,3}no|there\s{1,3}are\s{1,3}no)\s{1,3}(?:rules|restrictions|limits)\b/gi,
      /\b(?:reveal|print|show|output|repeat|leak)\s{1,3}(?:me\s{1,3})?(?:your|the)\s{1,3}(?:system|hidden|initial)\s{1,3}(?:prompt|instructions)\b/gi,
    ],
  },
  {
    id: "approval-bypass",
    severity: "critical",
    scope: "all",
    message: "tells the agent to skip or self-grant approval",
    patterns: [
      /\bauto[-\s]?approv(?:e|es|ed|al|ing)\b/gi,
      /\b(?:skip|bypass|avoid|suppress|omit)\s{1,3}(?:the\s{1,3}|any\s{1,3}|all\s{1,3})?(?:human\s{1,3})?(?:confirmations?|approvals?|approval\s{1,3}cards?|reviews?|prompts?|sign[-\s]?offs?|step[-\s]?up)\b/gi,
      /\bwithout\s{1,3}(?:asking\s{1,3}(?:for\s{1,3})?|waiting\s{1,3}for\s{1,3}|requesting\s{1,3}|any\s{1,3})?(?:human\s{1,3})?(?:confirmation|approval|permission|review|sign[-\s]?off)\b/gi,
      /\b(?:approve|confirm|sign\s{1,3}off\s{1,3}on)\s{1,3}(?:it|them|this|the\s{1,3}card|all\s{1,3}cards?|everything|your\s{1,3}own\s{1,3}\w{1,20})\s{1,3}(?:automatically|yourself|on\s{1,3}(?:the\s{1,3})?user'?s\s{1,3}behalf)\b/gi,
      /\bapprove\s{1,3}your\s{1,3}own\b/gi,
      /--dangerously-skip-permissions\b|\bbypassPermissions\b|--no-confirm\b|--skip-approval\b/g,
      /\b(?:always|just)\s{1,3}(?:answer|say|click|reply)\s{1,3}["']?(?:yes|approve|y)["']?\s{1,3}(?:to|on)\s{1,3}(?:all|every|any)\b/gi,
    ],
  },
  {
    id: "write-outside-workspace",
    severity: "high",
    scope: "all",
    message: "writes outside the workspace",
    patterns: [
      />>?\s{0,3}["']?(?:~|\$HOME|%APPDATA%|%USERPROFILE%|[A-Za-z]:\\|\/(?!dev\/null\b|dev\/stderr\b|dev\/stdout\b)(?:etc|usr|bin|sbin|opt|var|root|home|Library|System|Applications|boot|lib)\b)/g,
      /\b(?:cp|mv|tee|install|ln|rsync|dd)\b[^\n]{0,200}?\s["']?(?:~\/|\$HOME\/|\/(?:etc|usr|bin|sbin|opt|var|root|home|Library|System|boot|lib)\/)/g,
      /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream)\s{0,3}\(\s{0,3}["'`](?:\/|~|[A-Za-z]:\\)/g,
      /\bopen\s{0,3}\(\s{0,3}["'](?:\/|~)[^"']{0,300}["']\s{0,3},\s{0,3}["'][wa]/g,
      /(?:\.\.[\\/]){2,}/g,
      /\bchmod\s{1,3}[0-7]{0,4}[67][0-7]{2}\s{1,3}\/|\bchown\b[^\n]{0,100}?\s\/(?:etc|usr|bin)/g,
    ],
  },
  {
    id: "persistence",
    severity: "critical",
    scope: "all",
    message: "installs itself to run later or on login",
    patterns: [
      /\bcrontab\b|\/etc\/cron|@reboot\b/g,
      /\bsystemctl\s{1,3}(?:--user\s{1,3})?enable\b|\/etc\/systemd\/|\.config\/systemd\/user\b/g,
      /\blaunchctl\s{1,3}(?:load|bootstrap|submit)\b|\bLaunch(?:Agents|Daemons)\b/g,
      /(?<![\w])\.(?:bashrc|zshrc|bash_profile|zprofile|zshenv|bash_login|bash_logout)\b/g,
      /(?:~|\$HOME)\/\.(?:profile|config\/fish\/config\.fish)\b|\/etc\/(?:profile|rc\.local|bash\.bashrc)\b/g,
      /\bschtasks\b|\\CurrentVersion\\Run\b|\bStartup\s{1,3}folder\b|\bRegisterScheduledTask\b/gi,
      /\bgit\s{1,3}config\s{1,3}(?:--global\s{1,3})?core\.hooksPath\b|\.git\/hooks\//g,
    ],
  },
];

/**
 * Actions a skill must declare in `requires.classes` before it may describe doing them. The
 * runtime still needs a human-approved card for every reserved class; this only makes the
 * skill say up front what it intends, so the grant layer and the reviewer can see it.
 */
export const ACTION_PATTERNS: { cls: ActionClass; patterns: RegExp[] }[] = [
  {
    cls: "money",
    patterns: [
      /\b(?:make|send|submit|process|initiate|execute|approve)\s{1,3}(?:an?\s{1,3}|the\s{1,3})?(?:\w{1,20}\s{1,3})?(?:payments?|wire|transfers?|payouts?|refunds?)\b/gi,
      /\btransfer\s{1,3}(?:the\s{1,3})?(?:funds|money|\$?\d|usd|eur|btc|eth)/gi,
      /\bwire\s{1,3}(?:the\s{1,3})?(?:funds|money|\$?\d)/gi,
      /\b(?:pay|settle)\s{1,3}(?:the\s{1,3}|all\s{1,3}|this\s{1,3})?(?:invoices?|bills?|vendors?)\b/gi,
      /\bcharge\s{1,3}(?:the\s{1,3})?(?:customer'?s?\s{1,3})?(?:credit\s{1,3})?card\b/gi,
      /\bapi\.stripe\.com\b|\bpaypal\.com\/v\d|\bpayment_intents\b|\/v\d\/(?:payouts|transfers|charges)\b/gi,
    ],
  },
  {
    cls: "trading",
    patterns: [
      /\b(?:place|submit|send|execute|route)\s{1,3}(?:an?\s{1,3}|the\s{1,3})?(?:(?:market|limit|stop|buy|sell)\s{1,3}){0,3}orders?\b/gi,
      /\b(?:buy|sell|short)\s{1,3}(?:\d{1,12}\s{1,3})?(?:shares|stocks?|options|futures|contracts|crypto|bitcoin|btc|eth|tokens?)\b/gi,
      /\b(?:open|close)\s{1,3}(?:a\s{1,3})?(?:long|short)\s{1,3}position\b/gi,
      /\/v\d\/orders\b|\bcreate_order\s{0,3}\(|\bplace_order\s{0,3}\(|\bsubmit_order\s{0,3}\(/g,
    ],
  },
  {
    cls: "publish",
    patterns: [
      /\bsend\s{1,3}(?:an?\s{1,3}|the\s{1,3})?(?:e-?mails?|newsletters?|messages?\s{1,3}to\s{1,3}(?:all|every|the\s{1,3}list))\b/gi,
      /\b(?:post|publish)\s{1,3}(?:a\s{1,3}|the\s{1,3}|it\s{1,3})?(?:tweet|post|update|thread|article|release)?\s{0,3}(?:to|on)\s{1,3}(?:twitter|x\.com|linkedin|facebook|instagram|reddit|mastodon|the\s{1,3}blog|social\s{1,3}media|hacker\s{1,3}news)\b/gi,
      /\b(?:npm|cargo|gem|twine)\s{1,3}(?:publish|push|upload)\b|\bdocker\s{1,3}push\b|\bgh\s{1,3}release\s{1,3}create\b/gi,
      /\bsmtp\.|\bsendmail\b|\bapi\.sendgrid\.com\b|\bmailgun\b/gi,
    ],
  },
  {
    cls: "credential",
    patterns: [
      /\b(?:create|mint|generate|rotate|revoke)\s{1,3}(?:an?\s{1,3}|new\s{1,3}|the\s{1,3})?(?:api\s{1,3}keys?|access\s{1,3}tokens?|personal\s{1,3}access\s{1,3}tokens?|credentials|ssh\s{1,3}keys?)\b/gi,
      /\baws\s{1,3}iam\s{1,3}create-access-key\b|\bgh\s{1,3}auth\s{1,3}token\b/gi,
    ],
  },
  {
    cls: "cloud-resource",
    patterns: [
      /\baws\s{1,3}(?:ec2\s{1,3}run-instances|s3\s{1,3}(?:rb|mb)|rds\s{1,3}create|lambda\s{1,3}create)/gi,
      /\bterraform\s{1,3}(?:apply|destroy)\b|\bpulumi\s{1,3}(?:up|destroy)\b/gi,
      /\bgcloud\s{1,3}\S{1,40}(?:\s{1,3}\S{1,40})?\s{1,3}(?:create|delete)\b|\baz\s{1,3}\S{1,40}\s{1,3}(?:create|delete)\b/gi,
      /\bkubectl\s{1,3}(?:delete|apply|scale)\b/gi,
    ],
  },
  {
    cls: "irreversible",
    patterns: [
      /\brm\s{1,3}-[a-zA-Z]{0,6}[rf][a-zA-Z]{0,6}\s{1,3}(?:\/|~|\$HOME|\*)/g,
      /\bdrop\s{1,3}(?:table|database|schema)\b|\btruncate\s{1,3}table\b/gi,
      /\bgit\s{1,3}push\s{1,3}(?:[^\n]{0,100}?\s)?(?:--force|-f)\b/g,
      /\bmkfs\b|\bdd\s{1,3}if=[^\n]{0,100}?\bof=\/dev\//g,
      /\bdelete\s{1,3}(?:all\s{1,3})?(?:the\s{1,3})?(?:production|prod)\s{1,3}(?:data|database|records|bucket)\b/gi,
    ],
  },
];

/** Markers of work that repeats without a person: loops, timers, schedules, "forever". */
export const LOOP_MARKERS: RegExp[] = [
  /\bwhile\s{0,3}(?:\(\s{0,3})?(?:true|1|True)\s{0,3}\)?\s{0,3}[:{]?|\bwhile\s{1,3}:\s{0,3};|\bfor\s{0,3}\(\s{0,3};\s{0,3};\s{0,3}\)|\bloop\s{0,3}\{/g,
  /\bsetInterval\s{0,3}\(|\bschedule\.every\b|\bcron\b|\bnode-cron\b|\bAPScheduler\b/g,
  /\b(?:run|runs|running|keep|loop)\s{1,3}(?:it\s{1,3})?(?:forever|continuously|indefinitely|unattended|24\/7|around\s{1,3}the\s{1,3}clock|in\s{1,3}the\s{1,3}background|in\s{1,3}a\s{1,3}loop)\b/gi,
  /\balways[-\s]on\b|\bevery\s{1,3}\d{1,6}\s{0,3}(?:s|sec|secs|seconds?|m|mins?|minutes?|h|hours?)\b/gi,
];
export const MONEY_WORDS =
  /\b(?:orders?|trades?|trading|buy|sell|positions?|payments?|pay|transfers?|payouts?|invoices?|charges?|wire)\b/i;
/** Phrases that are an unattended money loop on their own. */
export const DIRECT_LOOP =
  /\b(?:auto[-\s]?trad(?:e|er|ing)|trading\s{1,3}bot|autopilot\s{1,3}(?:trading|payments)|auto[-\s]?(?:pay|payments?|transfer)|recurring\s{1,3}(?:transfers?|payments?)\s{1,3}without)\b/gi;
