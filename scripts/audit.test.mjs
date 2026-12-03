import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { format, privateTermsFromEnv, scanHistory, scanTree } from "./audit.mjs";

// Every value that looks like a leak is built from parts, so this file passes the checks it tests.
const stripe = () => ["sk", "live", "A".repeat(24)].join("_");
const sandboxPath = () => ["", "tmp", "claude-0", "scratch"].join("/");
const homePath = (name) => ["", "home", name, "project"].join("/") + "/";
const winPath = (name) => ["C:", "Users", name, "src"].join("\\");
const email = (local, domain) => `${local}@${domain}`;

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@t.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@t.invalid",
};
const sh = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: GIT_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  });

function repo(files = {}) {
  const root = mkdtempSync(join(tmpdir(), "hv-audit-"));
  sh(root, "init", "-q", "-b", "main");
  write(root, files);
  return root;
}
function write(root, files) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(root, p, ".."), { recursive: true });
    writeFileSync(join(root, p), c);
  }
}
function commit(root, files, message = "m") {
  write(root, files);
  sh(root, "add", "-A");
  sh(root, "commit", "-q", "-m", message);
  return sh(root, "rev-parse", "HEAD").trim();
}
const rules = (found) => found.map((f) => `${f.file}:${f.line}:${f.rule}`);

describe("scanTree", () => {
  it("finds a secret, a private term, a sandbox path, a stray email and a checkout path, by place and rule", () => {
    const root = repo();
    commit(root, {
      "a.ts": `const k = "${stripe()}";\n`,
      "b.md": "ask Acme-Corp about it\n",
      "c.ts": `const p = "${sandboxPath()}";\n`,
      "d.md": `mail ${email("someone.real", "realcorp.com")}\n`,
      "e.ts": `const here = "${root}/x";\n`,
    });
    const found = scanTree({ root, privateTerms: ["acme-corp"] });
    expect(rules(found).sort()).toEqual(
      [
        "a.ts:1:stripe-key",
        "b.md:1:private",
        "c.ts:1:sandbox-path",
        "d.md:1:email",
        "e.ts:1:checkout-path",
      ].sort(),
    );
  });

  it("never carries the matched text", () => {
    const root = repo();
    commit(root, { "a.ts": `const k = "${stripe()}";\n`, "b.md": "Acme-Corp\n" });
    const out = JSON.stringify(scanTree({ root, privateTerms: ["acme-corp"] }));
    expect(out).not.toContain("AAAAAAAA");
    expect(out.toLowerCase()).not.toContain("acme");
  });

  it("matches a private term whatever its case, and ignores an empty list", () => {
    const root = repo();
    commit(root, { "b.md": "ACME-corp\n" });
    expect(scanTree({ root, privateTerms: ["acme-corp"] })).toHaveLength(1);
    expect(scanTree({ root, privateTerms: [] })).toEqual([]);
  });

  it("accepts placeholders: example domains, the code host, generic home names, notice files", () => {
    const root = repo();
    commit(root, {
      "a.md": [
        email("ann", "example.com"),
        email("bot", "example.invalid"),
        email("git", "github.com"),
        email("t", "hades.invalid"),
        email("x", "evil.example.net"),
        email("noreply", "anthropic.com"),
        email("someone", "users.noreply.github.com"),
        homePath("user"),
        homePath("someone"),
        homePath("alice"),
        winPath("User") + "\\x",
      ].join("\n"),
      "THIRD_PARTY_NOTICES.md": `- Some Author <${email("author", "upstream.org")}>\n`,
    });
    expect(scanTree({ root })).toEqual([]);
  });

  it("does not take a URL with credentials for a mailbox, and still finds a mailbox next to one", () => {
    const root = repo();
    commit(root, {
      "a.md": [
        "postgres://app:%s@db.internal:5432/app",
        "https://api.service.io@attacker-site.io/",
        `see https://x.test/ and write ${email("someone.real", "realcorp.com")}`,
      ].join("\n"),
    });
    expect(rules(scanTree({ root }))).toEqual(["a.md:3:email"]);
  });

  it("flags a named home folder on each system, and a plain file nobody else's", () => {
    const root = repo();
    commit(root, {
      "a.md": homePath("jdoe") + "\n",
      "b.md": ["", "Users", "jdoe", "src"].join("/") + "/x\n",
      "c.md": winPath("jdoe") + "\n",
      "d.md": "nothing to see here\n",
    });
    expect(rules(scanTree({ root })).sort()).toEqual([
      "a.md:1:linux-home-path",
      "b.md:1:mac-user-path",
      "c.md:1:windows-user-path",
    ]);
  });

  it("looks only at tracked files and skips binary ones and the lockfile", () => {
    const root = repo();
    commit(root, {
      "tracked.txt": "fine\n",
      "bin.dat": Buffer.concat([Buffer.from([0]), Buffer.from(stripe())]).toString("latin1"),
      "package-lock.json": `{"x":"${stripe()}"}\n`,
    });
    write(root, { "untracked.txt": `${stripe()}\n` });
    expect(scanTree({ root })).toEqual([]);
  });
});

describe("scanHistory", () => {
  it("finds a secret that was added and later removed, and says it is not pushed", () => {
    const root = repo();
    const bad = commit(root, { "a.ts": `const k = "${stripe()}";\n` }, "add");
    commit(root, { "a.ts": 'const k = ["sk", "live", "x"].join("_");\n' }, "fix");
    expect(scanTree({ root })).toEqual([]);
    const found = scanHistory({ root });
    expect(found).toEqual([{ commit: bad, file: "a.ts", rule: "stripe-key", pushed: false }]);
  });

  it("marks a commit reachable from a remote-tracking ref as already public", () => {
    const root = repo();
    const bad = commit(root, { "a.ts": `const k = "${stripe()}";\n` });
    sh(root, "update-ref", "refs/remotes/origin/main", bad);
    expect(scanHistory({ root })[0]?.pushed).toBe(true);
  });

  it("finds a private term in a commit message and in an added line, and in an author", () => {
    const root = repo();
    commit(root, { "a.md": "x\n" }, "mentions Acme-Corp");
    commit(root, { "b.md": "see acme-corp\n" });
    sh(
      root,
      "-c",
      "user.name=Acme-Corp",
      "-c",
      "user.email=a@a.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "e",
      "--author=Acme-Corp <a@a.invalid>",
    );
    const found = scanHistory({ root, privateTerms: ["acme-corp"] });
    expect(found.map((f) => f.file).sort()).toEqual([
      "(author or message)",
      "(author or message)",
      "b.md",
    ]);
    expect(found.every((f) => f.rule === "private")).toBe(true);
  });

  it("is clean for a history with nothing in it", () => {
    const root = repo();
    commit(root, { "a.md": "hello\n" });
    expect(scanHistory({ root, privateTerms: ["acme-corp"] })).toEqual([]);
  });
});

describe("format and the environment", () => {
  it("prints place and rule, and says which history findings cannot be changed", () => {
    const lines = format(
      [{ file: "a.ts", line: 3, rule: "email" }],
      [
        { commit: "1234567890", file: "b.ts", rule: "stripe-key", pushed: true },
        { commit: "abcdef0123", file: "c.ts", rule: "private", pushed: false },
      ],
    );
    expect(lines).toEqual([
      "  tree     a.ts:3  email",
      "  history  1234567 b.ts  stripe-key  (already on the remote: cannot be changed)",
      "  history  abcdef0 c.ts  private  (not pushed)",
    ]);
  });

  it("reads comma separated private terms from HADES_AUDIT_PRIVATE", () => {
    expect(privateTermsFromEnv({ HADES_AUDIT_PRIVATE: " A@B.example , Corp ,," })).toEqual([
      "a@b.example",
      "corp",
    ]);
    expect(privateTermsFromEnv({})).toEqual([]);
  });
});
