/**
 * Detection rules: secrets that have a recognisable shape (vendor token formats, private keys,
 * JWTs, credentials inside URLs, "password = ..." assignments).
 *
 * Provenance: written from scratch from the vendors' public documentation of their token
 * formats. No rule text, regular expression or test data was copied from gitleaks or any other
 * scanner. The formats are from memory of that documentation and the fixtures in the tests are
 * synthetic, so a passing fixture proves the rule matches that shape, not that a vendor has not
 * changed theirs. Rules are a best-effort net for secrets the vault does not hold; the guarantee
 * for vault-held values is exact-match redaction (see `scrubber.ts`).
 *
 * Every rule must run in time linear in the text: bounded repetition, no nested quantifiers, and
 * a left-boundary lookbehind wherever the body's character class contains the prefix's
 * characters (so a run of prefixes cannot make every start position rescan the same body).
 * `scrubber.test.ts` runs each rule over adversarial 1 MB inputs.
 *
 * A rule reports spans to redact. Where a rule has context (`password=`, `Bearer `) only the
 * secret part is a span, so the output stays readable.
 */

export type Span = readonly [start: number, end: number];

export interface DetectionRule {
  /** Used in the marker, `[REDACTED:<id>]`. Lowercase letters, digits and hyphens. */
  readonly id: string;
  readonly description: string;
  /** Lowercase pre-filter: the rule runs only if the lowercased text contains one of these. */
  readonly keywords?: readonly string[];
  /** Spans to redact, as [start, end) indexes into `text`. */
  find(text: string): Span[];
}

interface RegexDef {
  id: string;
  description: string;
  pattern: string;
  flags?: string;
  /** Capture groups holding the secret; the first that took part is redacted. Default: whole match. */
  groups?: readonly number[];
  keywords?: readonly string[];
  /** Last say on a candidate (placeholders, identifiers, low entropy). */
  accept?: (value: string) => boolean;
}

type WithIndices = RegExpExecArray & { indices?: ReadonlyArray<[number, number] | undefined> };

function regexRule(def: RegexDef): DetectionRule {
  const re = new RegExp(def.pattern, `g${def.flags ?? ""}${def.groups ? "d" : ""}`);
  return {
    id: def.id,
    description: def.description,
    ...(def.keywords ? { keywords: def.keywords } : {}),
    find(text: string): Span[] {
      const out: Span[] = [];
      re.lastIndex = 0;
      for (let m = re.exec(text); m !== null; m = re.exec(text)) {
        if (m[0].length === 0) {
          re.lastIndex++;
          continue;
        }
        let start = m.index;
        let end = start + m[0].length;
        if (def.groups) {
          const ix = (m as WithIndices).indices;
          const hit = def.groups.map((g) => ix?.[g]).find((r) => r !== undefined);
          if (!hit) continue;
          [start, end] = hit;
        }
        if (end > start && (!def.accept || def.accept(text.slice(start, end))))
          out.push([start, end]);
      }
      return out;
    },
  };
}

// ------------------------------------------------------------------ value heuristics

/** Shannon entropy in bits per code unit. */
export function entropy(s: string): number {
  if (s.length === 0) return 0;
  const counts = new Map<number, number>();
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

const PLACEHOLDER =
  /^(?:change[-_]?me|example|your[-_ ]|xxx|todo|null$|none$|undefined$|placeholder|dummy|redacted|replace[-_]?me|<|\$\{|\{\{|%\w+%)/i;
const TEMPLATE_START = /^[$%{<([*]/;

/**
 * Character classes in `v`: lower, upper, digit, other. `strong` is true when there is a digit
 * or a symbol other than `. _ -` (which identifiers and kebab-case names are made of).
 */
function classCount(v: string): { classes: number; strong: boolean } {
  let lower = 0;
  let upper = 0;
  let digit = 0;
  let other = 0;
  let symbol = 0;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c >= 97 && c <= 122) lower = 1;
    else if (c >= 65 && c <= 90) upper = 1;
    else if (c >= 48 && c <= 57) digit = 1;
    else {
      other = 1;
      if (c !== 46 && c !== 95 && c !== 45) symbol = 1;
    }
  }
  return { classes: lower + upper + digit + other, strong: digit + symbol > 0 };
}

/**
 * Is this value, found after a key such as `password=`, plausibly a real secret? Placeholders,
 * code expressions, paths, URLs, identifiers and low-entropy words are not. Errs towards
 * redacting: a missed secret is worse than a mangled log line.
 */
export function looksSecret(v: string): boolean {
  if (v.length < 8) return false;
  if (TEMPLATE_START.test(v) || PLACEHOLDER.test(v)) return false;
  if (v.startsWith("/") || v.includes("://") || /[(){}<>]/.test(v)) return false; // path, URL, code
  if (/^(.)\1+$/.test(v)) return false; // "********", "xxxxxxxx"
  const { classes, strong } = classCount(v);
  if (classes < 2 || !strong) return false; // plain words, identifiers, kebab-case names
  return entropy(v) >= Math.min(3.0, Math.log2(v.length) - 0.7);
}

/** A value after an explicit flag or header is a secret unless it is clearly not. */
const notTemplate = (v: string): boolean =>
  v.length >= 6 && !TEMPLATE_START.test(v) && !PLACEHOLDER.test(v) && !v.startsWith("-");

const hasDigitAndLetter = (v: string): boolean => /[0-9]/.test(v) && /[A-Za-z]/.test(v);
const diverse = (v: string): boolean => notTemplate(v) && classCount(v).classes >= 2;

// ------------------------------------------------------------------ private keys

const PEM_BEGIN = "-----BEGIN ";
const PEM_DASHES = "-----";
/** Longest key body redacted whole; a longer one is treated as unterminated. */
const PEM_MAX_BODY = 128 * 1024;

const isBase64Body = (c: number): boolean =>
  (c >= 65 && c <= 90) ||
  (c >= 97 && c <= 122) ||
  (c >= 48 && c <= 57) ||
  c === 43 || // +
  c === 47 || // /
  c === 61 || // =
  c === 10 ||
  c === 13 ||
  c === 92; // backslash: JSON-escaped newlines (\n)

/**
 * PEM / PGP private key blocks. Hand-written (not a regex): a lazy `[\s\S]*?` between BEGIN and
 * END would rescan to the end of the text from every unterminated BEGIN. Here each END search is
 * cached per label, so the total work stays linear. A block with no END line (a key cut off by a
 * log limit) is redacted through the base64 lines that follow its header.
 */
function pemRule(
  id: string,
  description: string,
  wanted: (label: string) => boolean,
): DetectionRule {
  return {
    id,
    description,
    keywords: ["-----begin "],
    find(text: string): Span[] {
      const out: Span[] = [];
      const endAt = new Map<string, number>();
      let i = 0;
      while ((i = text.indexOf(PEM_BEGIN, i)) !== -1) {
        const labelStart = i + PEM_BEGIN.length;
        const labelEnd = text.indexOf(PEM_DASHES, labelStart);
        if (labelEnd === -1 || labelEnd - labelStart > 64) {
          i = labelStart;
          continue;
        }
        const label = text.slice(labelStart, labelEnd);
        const bodyStart = labelEnd + PEM_DASHES.length;
        if (!wanted(label)) {
          i = bodyStart;
          continue;
        }
        const footer = `-----END ${label}-----`;
        let e = endAt.get(label);
        if (e === undefined || (e !== -1 && e < bodyStart)) {
          e = text.indexOf(footer, bodyStart); // -1 stays valid for every later header
          endAt.set(label, e);
        }
        if (e !== -1 && e - bodyStart <= PEM_MAX_BODY) {
          const end = e + footer.length;
          out.push([i, end]);
          i = end;
          continue;
        }
        let j = bodyStart;
        const limit = Math.min(text.length, bodyStart + PEM_MAX_BODY);
        while (j < limit && isBase64Body(text.charCodeAt(j))) j++;
        out.push([i, j]);
        i = j;
      }
      return out;
    },
  };
}

// ------------------------------------------------------------------ the rules

const R = String.raw;
/** Left boundary for tokens whose body class contains the prefix's own characters. */
const LB = R`(?<![A-Za-z0-9_-])`;

const DB_SCHEMES = R`(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver|cockroachdb|clickhouse|couchdb|neo4j|memcached|kafka|nats|ldaps?|smtps?|imaps?|ftps?|sftp)`;
// user:password@ inside a URL; the password may itself contain '@' (the last '@' wins).
const USERINFO = R`://[^\s:/@"'<>]{0,128}:([^\s/"'<>]{1,256})@(?![^\s/@"'<>]{0,256}@)`;

const SECRET_KEYS = R`(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?token|credentials?)`;

export const DETECTION_RULES: readonly DetectionRule[] = [
  // ---- cloud providers
  regexRule({
    id: "aws-access-key-id",
    description: "AWS access key id (long-term and temporary)",
    pattern: R`(?<![A-Z0-9])(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AIPA|ANPA|ANVA|APKA|AROA|ASCA)[A-Z0-9]{16}(?![A-Z0-9])`,
  }),
  regexRule({
    id: "aws-secret-access-key",
    description: "AWS secret access key after its usual name",
    pattern: R`(?:aws_?secret_?(?:access_?)?key|secret_?access_?key)\\?["']?\s{0,4}[:=]\s{0,4}\\?["']?([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])`,
    flags: "i",
    groups: [1],
    keywords: ["secret"],
  }),
  regexRule({
    id: "aws-session-token",
    description: "AWS session token after its usual name",
    pattern: R`(?:aws_?session_?token|session_?token)\\?["']?\s{0,4}[:=]\s{0,4}\\?["']?([A-Za-z0-9/+=]{100,2048})`,
    flags: "i",
    groups: [1],
    keywords: ["token"],
  }),
  regexRule({
    id: "gcp-api-key",
    description: "Google API key",
    pattern: R`AIza[0-9A-Za-z_-]{35}`,
  }),
  regexRule({
    id: "gcp-oauth-client-secret",
    description: "Google OAuth client secret",
    pattern: R`GOCSPX-[A-Za-z0-9_-]{28}`,
  }),
  regexRule({
    id: "gcp-oauth-access-token",
    description: "Google OAuth access token",
    pattern: R`ya29\.[A-Za-z0-9_-]{30,2048}`,
  }),
  regexRule({
    id: "azure-access-key",
    description: "Azure storage / service bus key inside a connection string",
    pattern: R`(?:AccountKey|SharedAccessKey)=([A-Za-z0-9+/]{40,120}={0,2})`,
    groups: [1],
    keywords: ["accountkey", "sharedaccesskey"],
  }),
  regexRule({
    id: "azure-ad-client-secret",
    description: "Azure AD application client secret",
    pattern: R`[A-Za-z0-9_.-]{3}[78]Q~[A-Za-z0-9_.~-]{31,34}`,
    keywords: ["q~"],
  }),
  regexRule({
    id: "azure-sas-signature",
    description: "Azure shared access signature",
    pattern: R`[?&;]sig=([A-Za-z0-9%+/=]{40,300})`,
    groups: [1],
    keywords: ["sig="],
  }),
  regexRule({
    id: "digitalocean-token",
    description: "DigitalOcean personal, OAuth or refresh token",
    pattern: R`do[por]_v1_[a-f0-9]{64}`,
  }),

  // ---- source hosting and package registries
  regexRule({
    id: "github-pat",
    description: "GitHub personal access token (classic)",
    pattern: R`ghp_[A-Za-z0-9]{36,255}`,
  }),
  regexRule({
    id: "github-oauth-token",
    description: "GitHub OAuth access token",
    pattern: R`gho_[A-Za-z0-9]{36,255}`,
  }),
  regexRule({
    id: "github-app-token",
    description: "GitHub app user-to-server or server-to-server token",
    pattern: R`gh[us]_[A-Za-z0-9]{36,255}`,
  }),
  regexRule({
    id: "github-refresh-token",
    description: "GitHub refresh token",
    pattern: R`ghr_[A-Za-z0-9]{36,255}`,
  }),
  regexRule({
    id: "github-fine-grained-pat",
    description: "GitHub fine-grained personal access token",
    pattern: R`(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{50,255}`,
  }),
  regexRule({
    id: "gitlab-pat",
    description: "GitLab personal, project or group access token",
    pattern: R`${LB}glpat-[A-Za-z0-9_-]{20,100}`,
  }),
  regexRule({
    id: "gitlab-runner-token",
    description: "GitLab runner authentication token",
    pattern: R`${LB}glrt-[A-Za-z0-9_-]{20,100}`,
  }),
  regexRule({
    id: "gitlab-pipeline-trigger-token",
    description: "GitLab pipeline trigger token",
    pattern: R`glptt-[a-f0-9]{40}`,
  }),
  regexRule({
    id: "npm-access-token",
    description: "npm access token",
    pattern: R`npm_[A-Za-z0-9]{36}`,
  }),
  regexRule({
    id: "pypi-upload-token",
    description: "PyPI upload token (a macaroon)",
    pattern: R`${LB}pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,1000}`,
  }),
  regexRule({
    id: "rubygems-api-key",
    description: "RubyGems API key",
    pattern: R`rubygems_[a-f0-9]{48}`,
  }),
  regexRule({
    id: "docker-hub-pat",
    description: "Docker Hub personal access token",
    pattern: R`${LB}dckr_pat_[A-Za-z0-9_-]{20,64}`,
  }),
  regexRule({
    id: "npmrc-auth-token",
    description: "_authToken line in an .npmrc",
    pattern: R`_authToken\s{0,4}=\s{0,4}["']?([^\s"']{8,200})`,
    groups: [1],
    keywords: ["_authtoken"],
    accept: notTemplate,
  }),

  // ---- SaaS
  regexRule({
    id: "slack-token",
    description: "Slack bot, user, workspace or refresh token",
    pattern: R`(?<![A-Za-z0-9-])xox[abposr]-[A-Za-z0-9-]{10,100}`,
  }),
  regexRule({
    id: "slack-app-token",
    description: "Slack app-level token",
    pattern: R`xapp-\d-[A-Za-z0-9]{8,14}-\d{10,14}-[A-Za-z0-9]{40,64}`,
  }),
  regexRule({
    id: "slack-webhook-url",
    description: "Slack incoming webhook URL",
    pattern: R`https://hooks\.slack\.com/(?:services|workflows|triggers)/[A-Za-z0-9/_-]{20,100}`,
  }),
  regexRule({
    id: "stripe-secret-key",
    description: "Stripe secret or restricted API key",
    pattern: R`(?<![A-Za-z0-9])[rs]k_(?:live|test)_[A-Za-z0-9]{16,99}`,
  }),
  regexRule({
    id: "stripe-webhook-secret",
    description: "Stripe webhook signing secret",
    pattern: R`whsec_[A-Za-z0-9]{24,100}`,
  }),
  regexRule({
    id: "twilio-api-key",
    description: "Twilio API key sid",
    pattern: R`(?<![A-Za-z0-9])SK[0-9a-f]{32}(?![A-Za-z0-9])`,
  }),
  regexRule({
    id: "sendgrid-api-key",
    description: "SendGrid API key",
    pattern: R`SG\.[A-Za-z0-9_-]{16,32}\.[A-Za-z0-9_-]{30,64}`,
  }),
  regexRule({
    id: "mailgun-api-key",
    description: "Mailgun private API key",
    pattern: R`(?<![A-Za-z0-9])key-[0-9a-f]{32}(?![A-Za-z0-9])`,
  }),
  regexRule({
    id: "mailchimp-api-key",
    description: "Mailchimp API key",
    pattern: R`(?<![A-Za-z0-9])[0-9a-f]{32}-us[0-9]{1,2}(?![A-Za-z0-9])`,
    keywords: ["-us"],
  }),
  regexRule({
    id: "shopify-token",
    description: "Shopify access token",
    pattern: R`shp(?:at|ca|pa|ss)_[a-f0-9]{32}`,
  }),
  regexRule({
    id: "square-token",
    description: "Square access token or OAuth secret",
    pattern: R`(?<![A-Za-z0-9_-])(?:EAAA[A-Za-z0-9_-]{60}|sq0csp-[A-Za-z0-9_-]{43}|sq0atp-[A-Za-z0-9_-]{22})`,
  }),
  regexRule({
    id: "telegram-bot-token",
    description: "Telegram bot token",
    pattern: R`(?<![0-9])[0-9]{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])`,
    keywords: [":"],
  }),
  regexRule({
    id: "discord-bot-token",
    description: "Discord bot token",
    pattern: R`(?<![A-Za-z0-9_-])[MNO][A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,38}`,
    keywords: ["."],
  }),
  regexRule({
    id: "hashicorp-vault-token",
    description: "HashiCorp Vault service, batch or recovery token",
    pattern: R`(?<![A-Za-z0-9_.-])hv[sbr]\.[A-Za-z0-9_-]{24,200}`,
  }),
  regexRule({
    id: "terraform-cloud-token",
    description: "Terraform Cloud / Enterprise API token",
    pattern: R`[A-Za-z0-9]{14}\.atlasv1\.[A-Za-z0-9_=-]{60,70}`,
    keywords: ["atlasv1"],
  }),
  regexRule({
    id: "atlassian-api-token",
    description: "Atlassian API token",
    pattern: R`(?<![A-Za-z0-9_=-])ATATT3[A-Za-z0-9_=-]{100,300}`,
  }),
  regexRule({
    id: "notion-token",
    description: "Notion integration token",
    pattern: R`(?<![A-Za-z0-9_])(?:ntn_[A-Za-z0-9]{40,60}|secret_[A-Za-z0-9]{43})(?![A-Za-z0-9])`,
  }),
  regexRule({
    id: "linear-api-key",
    description: "Linear API key",
    pattern: R`lin_api_[A-Za-z0-9]{40}`,
  }),
  regexRule({
    id: "figma-token",
    description: "Figma personal access token",
    pattern: R`${LB}figd_[A-Za-z0-9_-]{40,100}`,
  }),
  regexRule({
    id: "airtable-token",
    description: "Airtable personal access token",
    pattern: R`(?<![A-Za-z0-9])pat[A-Za-z0-9]{14}\.[a-f0-9]{64}`,
  }),
  regexRule({
    id: "sentry-auth-token",
    description: "Sentry auth token",
    pattern: R`(?<![A-Za-z0-9_])sntry[su]_[A-Za-z0-9+/=_-]{40,500}`,
  }),
  regexRule({
    id: "postman-api-key",
    description: "Postman API key",
    pattern: R`PMAK-[a-f0-9]{24}-[a-f0-9]{34}`,
  }),
  regexRule({
    id: "huggingface-token",
    description: "Hugging Face access token",
    pattern: R`(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{34,100}`,
  }),
  regexRule({
    id: "groq-api-key",
    description: "Groq API key",
    pattern: R`gsk_[A-Za-z0-9]{52}`,
  }),
  regexRule({
    id: "replicate-api-token",
    description: "Replicate API token",
    pattern: R`(?<![A-Za-z0-9_])r8_[A-Za-z0-9]{37}`,
  }),
  regexRule({
    id: "age-secret-key",
    description: "age encryption secret key",
    pattern: R`AGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}`,
  }),

  // ---- model providers (the Anthropic rule is listed first so it labels `sk-ant-` keys)
  regexRule({
    id: "anthropic-api-key",
    description: "Anthropic API key",
    pattern: R`${LB}sk-ant-[A-Za-z0-9_-]{24,300}`,
  }),
  regexRule({
    id: "openai-api-key",
    description: "OpenAI-style secret key (sk-...)",
    pattern: R`${LB}sk-(?:(?:proj|svcacct|admin)-)?[A-Za-z0-9_-]{20,300}`,
    accept: hasDigitAndLetter,
  }),

  // ---- generic shapes
  regexRule({
    id: "jwt",
    description: "JSON Web Token",
    pattern: R`${LB}eyJ[A-Za-z0-9_-]{8,4096}\.eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{0,4096}`,
    keywords: ["eyj"],
  }),
  pemRule("private-key", "PEM private key (RSA, EC, DSA, OpenSSH, PKCS#8, encrypted)", (label) =>
    label.endsWith("PRIVATE KEY"),
  ),
  pemRule("pgp-private-key", "PGP private key block", (label) => label === "PGP PRIVATE KEY BLOCK"),
  regexRule({
    id: "db-connection-password",
    description: "Password inside a database or service connection string",
    pattern: R`(?<![A-Za-z0-9+.-])${DB_SCHEMES}${USERINFO}`,
    flags: "i",
    groups: [1],
    keywords: ["://"],
    accept: (v) => !TEMPLATE_START.test(v),
  }),
  regexRule({
    id: "url-basic-auth",
    description: "Password inside any URL (scheme://user:password@host)",
    pattern: R`(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{1,20}${USERINFO}`,
    groups: [1],
    keywords: ["://"],
    accept: (v) => !TEMPLATE_START.test(v),
  }),
  regexRule({
    id: "bearer-token",
    description: "Token after the word Bearer",
    pattern: R`(?<![A-Za-z0-9])bearer\s{1,8}["']?([A-Za-z0-9._~+/=-]{16,512})`,
    flags: "i",
    groups: [1],
    keywords: ["bearer"],
    accept: diverse,
  }),
  regexRule({
    id: "basic-auth-header",
    description: "Credentials in an Authorization: Basic header",
    pattern: R`authorization\\?["']?\s{0,4}[:=]\s{0,4}\\?["']?basic\s{1,8}([A-Za-z0-9+/]{8,512}={0,2})`,
    flags: "i",
    groups: [1],
    keywords: ["authorization"],
  }),
  regexRule({
    id: "authorization-header",
    description: "Credentials in any other Authorization header",
    pattern: R`authorization\\?["']?\s{0,4}[:=]\s{0,4}\\?["']?(?:[A-Za-z]{3,20}\s{1,8})?([A-Za-z0-9._~+/=-]{12,512})`,
    flags: "i",
    groups: [1],
    keywords: ["authorization"],
    accept: diverse,
  }),
  regexRule({
    id: "docker-config-auth",
    description: "Base64 credentials in a Docker config.json auth field",
    pattern: R`"auth"\s{0,4}:\s{0,4}"([A-Za-z0-9+/]{16,2000}={0,2})"`,
    groups: [1],
    keywords: [`"auth"`],
    accept: diverse,
  }),
  regexRule({
    id: "url-query-secret",
    description: "Secret-looking value in a URL query parameter",
    pattern: R`[?&;](?:access_token|refresh_token|id_token|token|api_key|apikey|key|secret|client_secret|password|passwd|signature|auth)=([^&\s"'#<>]{8,512})`,
    flags: "i",
    groups: [1],
    keywords: ["="],
    accept: looksSecret,
  }),
  regexRule({
    id: "cli-secret-flag",
    description: "Value of a --password / --token / --secret style flag",
    pattern: R`(?<![A-Za-z0-9-])--(?:password|passwd|token|secret|api-?key|auth-?token|client-?secret|access-?key)(?:\s{1,4}|=)(?:"([^"\r\n]{6,256})"|'([^'\r\n]{6,256})'|([^\s"']{6,256}))`,
    flags: "i",
    groups: [1, 2, 3],
    keywords: ["--"],
    accept: notTemplate,
  }),
  regexRule({
    id: "generic-secret-assignment",
    description: "High-entropy value assigned to password, secret, token, api_key and similar",
    pattern: R`${SECRET_KEYS}\\?["']?\s{0,4}(?:=>|:=|[:=])\s{0,4}(?:\\"([^"\\\r\n]{8,256})\\"|"([^"\r\n]{8,256})"|'([^'\r\n]{8,256})'|([^\s"',;\\]{8,256}))`,
    flags: "i",
    groups: [1, 2, 3, 4],
    keywords: [
      "password",
      "passwd",
      "pwd",
      "passphrase",
      "secret",
      "token",
      "api_key",
      "api-key",
      "apikey",
      "access_key",
      "access-key",
      "accesskey",
      "private_key",
      "private-key",
      "privatekey",
      "credential",
    ],
    accept: looksSecret,
  }),
];

export const RULE_IDS: readonly string[] = DETECTION_RULES.map((r) => r.id);
