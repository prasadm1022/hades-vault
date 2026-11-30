import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AhoCorasick } from "../src/ac";
import { DETECTION_RULES, RULE_IDS, entropy, looksSecret } from "../src/rules";
import { EXACT_RULE_ID, Scrubber, UNSCRUBBABLE, marker, scrub } from "../src/scrubber";
import { isIgnorable, secretVariants } from "../src/variants";

// ---------------------------------------------------------------- fixture helpers
// Fixtures are synthetic. Vendor prefixes are joined at run time so no token-shaped literal sits
// in the source (secret scanners would flag the repo, and push protection would refuse it).

const j = (...parts: string[]): string => parts.join("");
let counter = 1;
function gen(n: number, alphabet = ALNUM): string {
  let s = (counter++ * 2654435761) >>> 0 || 1;
  let out = "";
  for (let i = 0; i < n; i++) {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    out += alphabet[s % alphabet.length];
  }
  return out;
}
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const UPPER_DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const HEX = "0123456789abcdef";
const DIGITS = "0123456789";
const B64URL = `${ALNUM}-_`;
const B64 = `${ALNUM}+/`;
/** A password-like value with every character class, so the generic heuristics accept it. */
function strong(n: number): string {
  for (;;) {
    const v = gen(n, `${ALNUM}!#$%^&*-_.+=~?`);
    if (
      /^[A-Za-z0-9]/.test(v) &&
      /[a-z]/.test(v) &&
      /[A-Z]/.test(v) &&
      /[0-9]/.test(v) &&
      /[!#$%^&*\-_.+=~?]/.test(v)
    ) {
      return v;
    }
  }
}
const b64url = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
const pem = (label: string, lines = 4): string =>
  [
    j("-----BEGIN ", label, "-----"),
    ...Array.from({ length: lines }, () => gen(64, B64)),
    j("-----END ", label, "-----"),
  ].join("\n");

interface Fixture {
  id: string;
  /** The text the rule must find. */
  text: string;
  /** The part that must not survive scrubbing. */
  secret: string;
}
const fx = (id: string, secret: string, template = "%s"): Fixture => ({
  id,
  secret,
  text: template.replace("%s", secret),
});

const pemKey = pem("PRIVATE KEY");
const pgpKey = pem("PGP PRIVATE KEY BLOCK", 6);
const FIXTURES: Fixture[] = [
  fx("aws-access-key-id", j("AK", "IA", gen(16, UPPER_DIGITS)), "aws_access_key_id = %s"),
  fx("aws-access-key-id", j("AS", "IA", gen(16, UPPER_DIGITS)), "temporary %s here"),
  fx("aws-secret-access-key", gen(40, B64), "aws_secret_access_key = %s"),
  fx("aws-secret-access-key", gen(40, B64), `{"SecretAccessKey": "%s"}`),
  fx("aws-session-token", gen(120, B64), `AWS_SESSION_TOKEN="%s"`),
  fx("gcp-api-key", j("AI", "za", gen(35, B64URL)), "key %s"),
  fx("gcp-oauth-client-secret", j("GOC", "SPX-", gen(28, B64URL)), "client_secret: %s"),
  fx("gcp-oauth-access-token", j("ya", "29.", gen(60, B64URL)), "got %s from google"),
  fx(
    "azure-access-key",
    j(gen(86, B64), "=="),
    "DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=%s;EndpointSuffix=core.windows.net",
  ),
  fx("azure-ad-client-secret", j(gen(3), "8", "Q~", gen(34, `${ALNUM}_.~-`)), "secret %s"),
  fx(
    "azure-sas-signature",
    j(gen(43), "%3D"),
    "https://a.blob.core.windows.net/c?sv=2022&sig=%s&se=2030",
  ),
  fx("digitalocean-token", j("do", "p_v1_", gen(64, HEX)), "token %s"),
  fx("github-pat", j("gh", "p_", gen(36)), "remote https://%s@github.com/o/r"),
  fx("github-oauth-token", j("gh", "o_", gen(36)), "oauth %s"),
  fx("github-app-token", j("gh", "s_", gen(36)), "install %s"),
  fx("github-app-token", j("gh", "u_", gen(36)), "user %s"),
  fx("github-refresh-token", j("gh", "r_", gen(36)), "refresh %s"),
  fx("github-fine-grained-pat", j("github", "_pat_", gen(22), "_", gen(59)), "pat %s"),
  fx("gitlab-pat", j("gl", "pat-", gen(20, B64URL)), "gitlab %s"),
  fx("gitlab-runner-token", j("gl", "rt-", gen(20, B64URL)), "runner %s"),
  fx("gitlab-pipeline-trigger-token", j("gl", "ptt-", gen(40, HEX)), "trigger %s"),
  fx("npm-access-token", j("np", "m_", gen(36)), "npm publish with %s"),
  fx("pypi-upload-token", j("py", "pi-AgEIcHlwaS5vcmc", gen(70, B64URL)), "twine %s"),
  fx("rubygems-api-key", j("ruby", "gems_", gen(48, HEX)), "gem push %s"),
  fx("docker-hub-pat", j("dc", "kr_pat_", gen(27, B64URL)), "docker login %s"),
  fx("npmrc-auth-token", gen(36), "//registry.npmjs.org/:_authToken=%s"),
  fx(
    "slack-token",
    j("xo", "xb-", gen(12, DIGITS), "-", gen(12, DIGITS), "-", gen(24)),
    "SLACK %s",
  ),
  fx(
    "slack-app-token",
    j("xa", "pp-1-", gen(11, UPPER_DIGITS), "-", gen(12, DIGITS), "-", gen(48, HEX)),
    "app %s",
  ),
  fx(
    "slack-webhook-url",
    j(
      "https://hooks.sl",
      "ack.com/services/T",
      gen(8, UPPER_DIGITS),
      "/B",
      gen(10, UPPER_DIGITS),
      "/",
      gen(24),
    ),
    "post to %s now",
  ),
  fx("stripe-secret-key", j("sk", "_live_", gen(24)), "stripe %s"),
  fx("stripe-secret-key", j("rk", "_test_", gen(24)), "restricted %s"),
  fx("stripe-webhook-secret", j("wh", "sec_", gen(32)), "whsec %s"),
  fx("twilio-api-key", j("S", "K", gen(32, HEX)), "twilio %s"),
  fx("sendgrid-api-key", j("S", "G.", gen(22, B64URL), ".", gen(43, B64URL)), "sendgrid %s"),
  fx("mailgun-api-key", j("ke", "y-", gen(32, HEX)), "mailgun %s"),
  fx("mailchimp-api-key", j(gen(32, HEX), "-us", "14"), "mailchimp %s"),
  fx("shopify-token", j("sh", "pat_", gen(32, HEX)), "shopify %s"),
  fx("square-token", j("EA", "AA", gen(60, B64URL)), "square %s"),
  fx("telegram-bot-token", j(gen(10, DIGITS), ":", gen(35, B64URL)), "bot token %s"),
  fx(
    "discord-bot-token",
    j("M", gen(24, B64URL), ".", gen(6, B64URL), ".", gen(30, B64URL)),
    "discord %s",
  ),
  fx("hashicorp-vault-token", j("hv", "s.", gen(30, B64URL)), "VAULT_TOKEN %s"),
  fx("terraform-cloud-token", j(gen(14), ".atl", "asv1.", gen(64, `${ALNUM}_=-`)), "terraform %s"),
  fx("atlassian-api-token", j("AT", "ATT3", gen(150, `${B64URL}=`)), "jira %s"),
  fx("notion-token", j("ntn", "_", gen(46)), "notion %s"),
  fx("notion-token", j("sec", "ret_", gen(43)), "notion legacy %s"),
  fx("linear-api-key", j("lin", "_api_", gen(40)), "linear %s"),
  fx("figma-token", j("fi", "gd_", gen(44, B64URL)), "figma %s"),
  fx("airtable-token", j("pa", "t", gen(14), ".", gen(64, HEX)), "airtable %s"),
  fx("sentry-auth-token", j("sntr", "ys_", gen(80, B64)), "sentry %s"),
  fx("postman-api-key", j("PM", "AK-", gen(24, HEX), "-", gen(34, HEX)), "postman %s"),
  fx("huggingface-token", j("h", "f_", gen(37)), "hf %s"),
  fx("groq-api-key", j("gs", "k_", gen(52)), "groq %s"),
  fx("replicate-api-token", j("r", "8_", gen(37)), "replicate %s"),
  fx(
    "age-secret-key",
    j("AGE-SECRET-", "KEY-1", gen(58, "QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L")),
    "age %s",
  ),
  fx("anthropic-api-key", j("sk-a", "nt-api03-", gen(80, B64URL)), "anthropic %s"),
  fx("openai-api-key", j("s", "k-proj-", gen(60, B64URL)), "openai %s"),
  fx("openai-api-key", j("s", "k-", gen(48)), "legacy %s"),
  fx(
    "jwt",
    j(
      b64url({ alg: "HS256", typ: "JWT" }),
      ".",
      b64url({ sub: "1234567890", name: "Test" }),
      ".",
      gen(43, B64URL),
    ),
    "session=%s",
  ),
  fx("private-key", pemKey, "key:\n%s\nend"),
  fx("private-key", pem("RSA PRIVATE KEY", 12), "%s"),
  fx("private-key", pem("OPENSSH PRIVATE KEY", 3), "%s"),
  fx("private-key", pem("ENCRYPTED PRIVATE KEY", 5), "%s"),
  fx("pgp-private-key", pgpKey, "%s"),
  fx("db-connection-password", strong(16), "postgres://app:%s@db.internal:5432/app"),
  fx("db-connection-password", strong(14), "REDIS_URL=redis://:%s@cache.internal:6379/0"),
  fx(
    "db-connection-password",
    gen(12),
    "mongodb+srv://svc:%s@cluster0.example.net/db?retryWrites=true",
  ),
  fx("url-basic-auth", strong(16), "git clone https://deploy:%s@example.com/o/r.git"),
  fx("bearer-token", gen(40, `${B64URL}.`), "the header is Bearer %s"),
  fx(
    "basic-auth-header",
    Buffer.from(`admin:${strong(14)}`).toString("base64"),
    `curl -H "Authorization: Basic %s" https://x.example`,
  ),
  fx("authorization-header", gen(40, B64URL), "Authorization: Token %s"),
  fx(
    "docker-config-auth",
    Buffer.from(`user:${gen(24)}`).toString("base64"),
    `{"auths":{"registry.example.com":{"auth":"%s"}}}`,
  ),
  fx("url-query-secret", gen(32, B64URL), "GET /cb?state=1&access_token=%s HTTP/1.1"),
  fx("cli-secret-flag", strong(14), "deploy --password %s --verbose"),
  fx("cli-secret-flag", strong(14), "deploy --token=%s"),
  fx("generic-secret-assignment", strong(16), "export DB_PASSWORD=%s"),
  fx("generic-secret-assignment", strong(20), `{"api_key": "%s", "retries": 3}`),
  fx("generic-secret-assignment", strong(18), "client_secret: '%s'"),
  fx("generic-secret-assignment", strong(18), String.raw`{\"password\": \"%s\"}`),
  fx("generic-secret-assignment", strong(18), "credentials => %s"),
];

describe("detection rules", () => {
  it("ships at least 30 rules with unique, well-formed ids", () => {
    expect(DETECTION_RULES.length).toBeGreaterThanOrEqual(30);
    expect(new Set(RULE_IDS).size).toBe(RULE_IDS.length);
    for (const id of RULE_IDS) expect(id).toMatch(/^[a-z0-9-]{1,40}$/);
  });

  it("has a fixture for every rule, and none for a rule that does not exist", () => {
    const covered = new Set(FIXTURES.map((f) => f.id));
    expect(RULE_IDS.filter((id) => !covered.has(id))).toEqual([]);
    expect([...covered].filter((id) => !RULE_IDS.includes(id))).toEqual([]);
    expect(FIXTURES.length).toBeGreaterThanOrEqual(30);
  });

  it.each(FIXTURES.map((f, i) => [f.id, i] as const))(
    "%s: finds exactly the secret and redacts it (fixture %i)",
    (id, i) => {
      const f = FIXTURES[i]!;
      const rule = DETECTION_RULES.find((r) => r.id === id)!;
      const spans = rule.find(f.text);
      expect(spans.map(([s, e]) => f.text.slice(s, e))).toEqual([f.secret]);
      const out = scrub(f.text);
      expect(out).not.toContain(f.secret);
      expect(out).toContain(marker(id));
      expect(out).toBe(scrub(out)); // idempotent
    },
  );

  it("keeps the surrounding text readable", () => {
    const f = FIXTURES.find((x) => x.id === "generic-secret-assignment")!;
    expect(scrub(`${f.text}\nnext line`)).toBe(
      `export DB_PASSWORD=${marker("generic-secret-assignment")}\nnext line`,
    );
    expect(scrub("clone https://deploy:hunter2hunter2@example.com/o/r.git please")).toBe(
      `clone https://deploy:${marker("url-basic-auth")}@example.com/o/r.git please`,
    );
  });

  it("redacts every occurrence, and several different secrets in one text", () => {
    const a = FIXTURES.find((x) => x.id === "github-pat")!;
    const b = FIXTURES.find((x) => x.id === "npm-access-token")!;
    const out = scrub(`${a.text}\n${b.text}\n${a.text}`);
    expect(out).not.toContain(a.secret);
    expect(out).not.toContain(b.secret);
    expect(out.match(/\[REDACTED:github-pat\]/g)).toHaveLength(2);
    expect(out).toContain(marker("npm-access-token"));
  });

  it("redacts private keys whole, unterminated ones through their body, and keeps public material", () => {
    const body = pem("PRIVATE KEY", 20);
    expect(scrub(`before\n${body}\nafter`)).toBe(`before\n${marker("private-key")}\nafter`);
    // JSON-escaped newlines, as they appear in a service-account file.
    const escaped = body.replaceAll("\n", "\\n");
    expect(scrub(`{"private_key": "${escaped}"}`)).toBe(
      `{"private_key": "${marker("private-key")}"}`,
    );
    // Cut off by a log limit: no footer.
    const cut = body.slice(0, body.indexOf("-----END"));
    const out = scrub(`log: ${cut}`);
    expect(out).toBe(`log: ${marker("private-key")}`);
    // Certificates and public keys are not secret.
    const cert = pem("CERTIFICATE");
    const pub = pem("PUBLIC KEY");
    expect(scrub(`${cert}\n${pub}`)).toBe(`${cert}\n${pub}`);
    // Two keys, one rule each.
    const two = scrub(`${pem("RSA PRIVATE KEY")}\nmiddle\n${pem("EC PRIVATE KEY")}`);
    expect(two).toBe(`${marker("private-key")}\nmiddle\n${marker("private-key")}`);
  });
});

describe("false positives", () => {
  const BENIGN = [
    "The quick brown fox jumps over the lazy dog. Tokens are issued per run; the secret is held by the vault.",
    "commit a226d0d4e5f67a8b9c0d1e2f3a4b5c6d7e8f9a0b\nAuthor: someone\n",
    "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    "id 550e8400-e29b-41d4-a716-446655440000 created 2026-11-30T12:00:00.000Z",
    "see https://example.com/a/b?x=1&y=2#frag and http://user@example.com/",
    "handle hv-secret://github/token and hv-secret://stripe/live-key are handles, not secrets",
    "const token = getToken(); const apiKey = process.env.OPENAI_API_KEY; password: string;",
    "function login(password: string, token?: string): Promise<void>",
    "secret: z.string().min(8), token: Token | undefined, api_key = settings.api_key",
    "Authorization: Bearer ${TOKEN}\npassword: ********\nAPI_KEY=changeme\ntoken=${GITHUB_TOKEN}",
    "secret: <your-secret-here>  password: {{ .Values.password }}  token: %TOKEN%",
    '{"password": "required", "token": "expired", "secret": "disabled-in-test"}',
    "ERROR token expired for user alice; password incorrect; secret rotated",
    "PWD=/home/user/project  secret=/run/secrets/db_password  token_file=./token.txt",
    "task-oriented risk-averse-and-long-name disk-usage-statistics-aaaaaaaaaa",
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    pem("CERTIFICATE", 6),
    "- [x] rotate keys\n- [ ] update the token docs\n| key | value |\n| --- | ----- |",
    "0123456789 3.14159 1e10 2026-11-30 12:34:56 v1.2.3 ^1.2.3 ~4.5.6",
    "line1\nline2\r\nline3\ttabbed  spaced nbsp",
  ];

  it.each(BENIGN.map((s, i) => [i, s] as const))("leaves benign text %i alone", (_i, s) => {
    expect(scrub(s)).toBe(s);
  });

  it("is also unchanged when vault secrets are tracked", () => {
    const sc = new Scrubber();
    sc.track("a", "Zq9-unrelated-secret-value-1");
    for (const s of BENIGN) expect(sc.scrub(s)).toBe(s);
  });

  it("looksSecret separates placeholders and identifiers from credentials", () => {
    for (const no of [
      "changeme123",
      "********",
      "process.env.TOKEN",
      "required",
      "${SECRET}",
      "/run/secrets/x",
      "a(b)c1d2e3",
      "short1!",
      "xxxxxxxx",
    ]) {
      expect(looksSecret(no), no).toBe(false);
    }
    for (const yes of [
      "Xk9#mP2$vLq7wZ",
      "d41d8cd98f00b204e9800998ecf8427e",
      "p4ssw0rd!x",
      ["sk", "live", "4eC39HqLyjWDarjtT1zdp7dc"].join("_"),
    ]) {
      expect(looksSecret(yes), yes).toBe(true);
    }
    expect(entropy("aaaa")).toBe(0);
    expect(entropy("abcd")).toBeCloseTo(2);
  });
});

// ---------------------------------------------------------------- exact match of vault values

const SECRET = "c0rrect-H0rse_Battery.Staple/9x!";
const MARK = marker(EXACT_RULE_ID);

function tracking(...values: string[]): Scrubber {
  const sc = new Scrubber();
  values.forEach((v, i) => sc.track(`s${i}`, v));
  return sc;
}

describe("exact-match redaction of vault-held values", () => {
  it("catches the plain value anywhere, including inside other text", () => {
    const sc = tracking(SECRET);
    expect(sc.scrub(`a ${SECRET} b`)).toBe(`a ${MARK} b`);
    expect(sc.scrub(`x${SECRET}y${SECRET}`)).toBe(`x${MARK}y${MARK}`);
    expect(sc.scrub(`no secret here`)).toBe("no secret here");
  });

  it("catches a value split by whitespace, newlines, tabs and invisible characters", () => {
    const sc = tracking(SECRET);
    const splits = [
      SECRET.replace("-H0rse", "-\nH0rse"),
      SECRET.replace(/_/g, " _ "),
      SECRET.split("").join(" "),
      SECRET.slice(0, 10) + "\r\n\t  " + SECRET.slice(10),
      SECRET.slice(0, 7) + "​" + SECRET.slice(7, 15) + "­" + SECRET.slice(15),
      SECRET.slice(0, 9) + " " + SECRET.slice(9),
    ];
    for (const s of splits) {
      expect(sc.scrub(`pre ${s} post`), JSON.stringify(s)).toBe(`pre ${MARK} post`);
    }
  });

  it("catches base64 and base64url at every alignment, alone or inside a larger blob", () => {
    const sc = tracking(SECRET);
    for (let p = 0; p <= 5; p++) {
      for (let q = 0; q <= 5; q++) {
        const raw = Buffer.from(`${"u".repeat(p)}${SECRET}${"w".repeat(q)}`);
        for (const enc of [raw.toString("base64"), raw.toString("base64url")]) {
          const out = sc.scrub(enc);
          expect(out, enc).toContain(MARK);
          // Only the characters that mix in neighbouring bytes may remain.
          expect(out.replace(MARK, "").length, enc).toBeLessThanOrEqual(
            Math.ceil(((p + q) * 4) / 3) + 4,
          );
        }
      }
    }
    const basic = Buffer.from(`admin:${SECRET}`).toString("base64");
    expect(sc.scrub(`Authorization: Basic ${basic}`)).toBe(`Authorization: Basic ${MARK}`);
  });

  it("catches URL-encoded forms: standard, lowercase, strict, form style and twice-encoded", () => {
    const value = "p@ss word/with+odd!chars(1)*'x";
    const sc = tracking(value);
    const uri = encodeURIComponent(value);
    const forms = [
      uri,
      uri.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
      uri.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
      uri.replace(/%20/g, "+"),
      encodeURIComponent(uri),
      [...Buffer.from(value)].map((b) => `%${b.toString(16).padStart(2, "0")}`).join(""),
    ];
    for (const f of forms) expect(sc.scrub(`?q=${f}&x=1`), f).toBe(`?q=${MARK}&x=1`);
  });

  it("catches hex, JSON-escaped and ASCII-escaped forms", () => {
    const value = 'pässw"örd\\ /line\nbreak-12345';
    const sc = tracking(value);
    const hex = Buffer.from(value).toString("hex");
    expect(sc.scrub(`h=${hex}`)).toBe(`h=${MARK}`);
    expect(sc.scrub(`h=${hex.toUpperCase()}`)).toBe(`h=${MARK}`);
    expect(sc.scrub(`z${hex}z`)).toBe(`z${MARK}z`);
    const json = JSON.stringify({ k: value });
    expect(sc.scrub(json)).toBe(`{"k":"${MARK}"}`);
    const ascii = json.replace(
      /[\u0080-\uffff]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
    expect(sc.scrub(ascii)).toBe(`{"k":"${MARK}"}`);
  });

  it("redacts the longest variant when several overlap, and merges touching matches", () => {
    const value = "abcdefgh12345678";
    const sc = tracking(value, "abcdefgh12345678abcdefgh12345678");
    expect(sc.scrub(`[${value}${value}]`)).toBe(`[${MARK}]`);
    expect(sc.scrub(`${value} ${value}`)).toBe(`${MARK} ${MARK}`.replace(`${MARK} ${MARK}`, MARK));
  });

  it("handles several values, non-BMP characters and lone surrogates without throwing", () => {
    const sc = tracking(
      "first-secret-value-1",
      "second-secret-value-2",
      "emoji-\u{1f510}-secret-3",
      "lone-\ud800-surrogate-4",
    );
    const out = sc.scrub(
      "a first-secret-value-1 b second-secret-value-2 c emoji-\u{1f510}-secret-3 d lone-\ud800-surrogate-4",
    );
    expect(out).toBe(`a ${MARK} b ${MARK} c ${MARK} d ${MARK}`);
  });

  it("ignores values too short to match safely, and values that are only whitespace", () => {
    const sc = tracking("short", "       ", "a b c d");
    const text = "short and a b c d and       ";
    expect(sc.scrub(text)).toBe(text);
    // Encodings of a short value are long enough to match, the raw squeezed form is not.
    expect(secretVariants("a b c d")).not.toContain("abcd");
  });

  it("keeps redacting a value after it was rotated away or deleted, until clear()", () => {
    const sc = new Scrubber();
    sc.track("id1", "old-value-0123456789");
    sc.track("id1", "new-value-9876543210"); // rotation
    expect(sc.scrub("old-value-0123456789 new-value-9876543210")).toBe(`${MARK} ${MARK}`);
    sc.untrack("id1"); // deletion
    expect(sc.trackedCount).toBe(0);
    expect(sc.scrub("new-value-9876543210")).toBe(MARK);
    sc.clear();
    expect(sc.scrub("new-value-9876543210 old-value-0123456789")).toBe(
      "new-value-9876543210 old-value-0123456789",
    );
  });

  it("combines with the rules, and rules do not need any tracked value", () => {
    const sc = tracking(SECRET);
    const tok = j("gh", "p_", gen(36));
    const out = sc.scrub(`${SECRET} and ${tok}`);
    expect(out).toBe(`${MARK} and ${marker("github-pat")}`);
  });
});

describe("variants", () => {
  it("never yields a variant shorter than 8 characters, and squeezes whitespace out of every one", () => {
    for (const v of secretVariants("ab cd\tef\ngh12 345")) {
      expect(v.length).toBeGreaterThanOrEqual(8);
      expect([...v].some((ch) => isIgnorable(ch.charCodeAt(0)))).toBe(false);
    }
  });
});

describe("Aho-Corasick", () => {
  it("reports the longest pattern ending at each position", () => {
    const ac = new AhoCorasick();
    ["he", "she", "his", "hers"].forEach((p) => ac.add(p));
    ac.build();
    const found: string[] = [];
    const text = "ushers";
    ac.scan(
      Buffer.from(text, "latin1").map((c) => c),
      (s, e) => found.push(text.slice(s, e)),
    );
    expect(found).toEqual(["she", "hers"]);
  });

  it("scanIgnoring maps matches back to the original string", () => {
    const ac = new AhoCorasick();
    ac.add("abcdef");
    ac.build();
    const hits: Array<[number, number]> = [];
    ac.scanIgnoring(
      "xx a b\nc  def yy",
      (c) => c === 32 || c === 10,
      (s, e) => hits.push([s, e]),
    );
    expect(hits).toEqual([[3, 13]]);
  });

  it("cannot be used before build, or extended after it", () => {
    const ac = new AhoCorasick();
    ac.add("abc");
    expect(() => ac.scan([97], () => {})).toThrow(/not built/);
    ac.build();
    expect(() => ac.add("x")).toThrow(/already built/);
  });
});

// ---------------------------------------------------------------- idempotency and no-leak properties

describe("properties", () => {
  const tokenText = fc.constantFrom(...FIXTURES.map((f) => f.text));
  const noise = fc.oneof(
    fc.string({ maxLength: 40 }),
    fc.constantFrom(
      " ",
      "\n",
      "=",
      ":",
      "-",
      "_",
      "/",
      '"',
      "'",
      "@",
      "://",
      "Bearer ",
      "password=",
      "[REDACTED:x]",
      "[REDACTED:vault-secret]",
      "eyJ",
      "sk-",
      "--token ",
    ),
  );
  const mixed = fc.array(fc.oneof(tokenText, noise), { maxLength: 12 }).map((xs) => xs.join(""));

  it("scrub is idempotent on arbitrary text, token-laden text and glued tokens", () => {
    const sc = tracking("idempotent-secret-value-77");
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 200 }),
          fc.string({ unit: "binary", maxLength: 100 }),
          mixed,
        ),
        (s) => {
          const once = sc.scrub(s);
          expect(sc.scrub(once)).toBe(once);
        },
      ),
      { numRuns: 600 },
    );
  });

  it("a tracked value never survives, in any form, wherever it sits", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9]{12,40}$/),
        fc.string({ maxLength: 30 }),
        fc.string({ maxLength: 30 }),
        fc.constantFrom("raw", "b64", "b64url", "uri", "hex", "json", "split"),
        (value, pre, post, form) => {
          fc.pre(!"[REDACTED:vault-secret]".includes(value));
          const sc = tracking(value);
          const encoded = {
            raw: value,
            b64: Buffer.from(value).toString("base64"),
            b64url: Buffer.from(value).toString("base64url"),
            uri: encodeURIComponent(value),
            hex: Buffer.from(value).toString("hex"),
            json: JSON.stringify(value).slice(1, -1),
            split: `${value.slice(0, 5)} \n ${value.slice(5)}`,
          }[form]!;
          const out = sc.scrub(`${pre}${encoded}${post}`);
          expect(out).not.toContain(value);
          if (form !== "raw" && form !== "json") expect(out).not.toContain(encoded);
          expect(out).toContain(MARK);
        },
      ),
      { numRuns: 300 },
    );
  });
});

// ---------------------------------------------------------------- markers

describe("markers and fail-closed behaviour", () => {
  it("never matches inside or across an existing marker", () => {
    const sc = tracking("REDACTED-value-12345", "vault-secret-value-12");
    const text = `${marker("github-pat")} and ${MARK} and ${marker("jwt")}`;
    expect(sc.scrub(text)).toBe(text);
    // A value that is spelled like a marker's content cannot corrupt one.
    const odd = tracking("[REDACTED:vault-secret]");
    expect(odd.scrub(`x ${MARK} y`)).toBe(`x ${MARK} y`);
  });

  it("does not let a marker hide a neighbouring secret", () => {
    const tok = j("gh", "p_", gen(36));
    expect(scrub(`${marker("jwt")}${tok}`)).toBe(`${marker("jwt")}${marker("github-pat")}`);
  });

  it("finds a token that only becomes visible once its neighbour is replaced (second pass)", () => {
    // `sk-` needs a left boundary; glued to an npm token it is only a candidate after the
    // first replacement. The fixed-point loop must still catch it, and the result be stable.
    const npm = j("np", "m_", gen(36));
    const sk = j("s", "k-proj-", gen(40, B64URL));
    const out = scrub(`${npm}${sk}`);
    expect(out).toBe(`${marker("npm-access-token")}${marker("openai-api-key")}`);
    expect(scrub(out)).toBe(out);
  });

  it("withholds the text if it cannot settle", () => {
    // A rule that always finds something new: output grows a marker each pass.
    const forever = {
      id: "forever",
      description: "test only",
      find: (t: string) => (t.length > 0 ? ([[0, 1]] as Array<[number, number]>) : []),
    };
    const sc = new Scrubber({ rules: [forever] });
    expect(sc.scrub("abcdefghijklmnop")).toBe(UNSCRUBBABLE);
    expect(sc.scrub("abcdef")).toBe(marker("forever").repeat(6)); // Settles within the limit.
    expect(sc.scrub(UNSCRUBBABLE)).toBe(UNSCRUBBABLE);
  });

  it("coerces non-strings instead of throwing", () => {
    expect(scrub(undefined as unknown as string)).toBe("undefined");
    expect(scrub("")).toBe("");
  });
});

describe("sanitize", () => {
  it("scrubs every string in a JSON-like value, keys included, and leaves other types alone", () => {
    const sc = tracking(SECRET);
    const tok = j("gh", "p_", gen(36));
    const when = new Date(0);
    const out = sc.sanitize({
      msg: `value ${SECRET}`,
      [SECRET]: 1,
      list: [tok, 2, null, true, { deep: `x ${tok}` }],
      when,
      n: 3,
    }) as Record<string, unknown>;
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(JSON.stringify(out)).not.toContain(tok);
    expect(out.msg).toBe(`value ${MARK}`);
    expect(out[MARK]).toBe(1);
    expect(out.when).toBe(when);
    expect(out.n).toBe(3);
  });

  it("cuts off absurdly deep or cyclic structures", () => {
    const sc = new Scrubber();
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(JSON.stringify(sc.sanitize(cyc))).toContain("[REDACTED:too-deep]");
  });
});

// ---------------------------------------------------------------- linear time

const ms = (fn: () => void): number => {
  const t = performance.now();
  fn();
  return performance.now() - t;
};
const MB = 1024 * 1024;
const repeat = (s: string, bytes: number): string =>
  s.repeat(Math.ceil(bytes / s.length)).slice(0, bytes);

describe("linear time", () => {
  const sc = new Scrubber();
  for (let i = 0; i < 40; i++) sc.track(`k${i}`, gen(24 + (i % 40), B64URL));
  sc.track("pem", pemKey);

  // Inputs aimed at the usual quadratic traps: long runs of a token class, repeated prefixes with
  // no body, unterminated PEM headers, and separators that never complete a pattern.
  const ADVERSARIAL: Array<[string, string]> = [
    ["one long run of letters", "a"],
    ["one long run of equals signs", "="],
    ["one long run of whitespace", " "],
    ["run of base64url", "Ab0_-"],
    ["prefixes with no body: eyJ", "eyJ"],
    ["prefixes with no body: sk-", "sk-"],
    ["prefixes with no body: ghp_", "ghp_"],
    ["keys with no value", "password="],
    ["keys with spaces then no value", "token      "],
    ["scheme separators", "postgres://u:p"],
    ["at signs", "x:y@"],
    ["bearer words", "Bearer "],
    ["unterminated PEM headers", j("-----BEGIN ", "PRIVATE KEY", "-----\n")],
    [
      "PEM with a body but no footer",
      j("-----BEGIN ", "RSA PRIVATE KEY", "-----\n", gen(64, B64), "\n"),
    ],
    ["authorization headers", "Authorization: "],
    ["query separators", "?a=b&token=x;"],
    ["redaction markers", "[REDACTED:x][REDACTED"],
    ["dots and dashes", "a.b-c."],
  ];

  it.each(ADVERSARIAL)("1 MB of %s is scrubbed in bounded time", (_name, unit) => {
    const text = repeat(unit, MB);
    const t = ms(() => sc.scrub(text));
    expect(t).toBeLessThan(4000);
  });

  it("time grows linearly: 4x the input costs well under 10x the time", () => {
    for (const unit of [
      "password=",
      "eyJ",
      "Bearer ",
      "postgres://u:p",
      j("-----BEGIN ", "PRIVATE KEY", "-----\n"),
      "aaaa ",
    ]) {
      const small = repeat(unit, MB / 4);
      const big = repeat(unit, MB);
      sc.scrub(small); // warm up
      const t1 = Math.max(
        ms(() => sc.scrub(small)),
        30,
      );
      const t4 = ms(() => sc.scrub(big));
      expect(t4, unit).toBeLessThan(t1 * 10);
    }
  });

  it("every rule alone is linear on its own fixture, repeated, truncated and glued (256 KiB)", () => {
    for (const f of FIXTURES) {
      const rule = DETECTION_RULES.find((r) => r.id === f.id)!;
      const inputs = [
        repeat(`${f.text}\n`, MB / 4),
        repeat(`${f.text.slice(0, -1)}\n`, MB / 4),
        repeat(f.text.slice(0, Math.ceil(f.text.length / 2)), MB / 4),
        repeat(f.text, MB / 4),
      ];
      for (const input of inputs) {
        const t = ms(() => rule.find(input));
        expect(t, `${f.id}`).toBeLessThan(2000);
      }
    }
  });

  it("scrubs 1 MB of dense secrets and 1 MB of prose with 40 tracked values quickly, and stays stable", () => {
    const dense = repeat(FIXTURES.map((f) => f.text).join("\n") + "\n", MB);
    let out = "";
    expect(ms(() => (out = sc.scrub(dense)))).toBeLessThan(6000);
    for (const f of FIXTURES.slice(0, 20)) expect(out).not.toContain(f.secret);
    const prose = repeat("lorem ipsum dolor sit amet, consectetur adipiscing elit. ", MB);
    expect(ms(() => sc.scrub(prose))).toBeLessThan(2000);
    expect(sc.scrub(prose)).toBe(prose);
  });
});
