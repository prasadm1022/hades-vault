// Fails when a complete, realistic provider token appears as a literal in a tracked file.
// GitHub push protection blocks pushes that contain them, and a leaked real key is worse.
// Test fixtures must assemble such values from parts at runtime, e.g. ["sk", "live", x].join("_").
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const RULES = [
  ["stripe-key", /\b[sr]k_(?:live|test)_[0-9A-Za-z]{20,}/],
  ["github-token", /\bgh[pousr]_[0-9A-Za-z]{30,}/],
  ["github-pat", /\bgithub_pat_[0-9A-Za-z_]{40,}/],
  ["slack-token", /\bxox[abprs]-[0-9A-Za-z-]{20,}/],
  ["aws-access-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["anthropic-key", /\bsk-ant-[0-9A-Za-z_-]{20,}/],
  ["openai-key", /\bsk-(?:proj-)?[0-9A-Za-z_-]{40,}/],
  ["sendgrid-key", /\bSG\.[0-9A-Za-z_-]{16,}\.[0-9A-Za-z_-]{16,}/],
  ["npm-token", /\bnpm_[0-9A-Za-z]{36}\b/],
  ["private-key-block", /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY(?: BLOCK)?-----/],
];

const SELF = "scripts/check-secret-literals";

export function findSecretLiterals({ root = process.cwd(), files } = {}) {
  const list =
    files ??
    execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    })
      .split("\0")
      .filter(Boolean);
  const hits = [];
  for (const f of list) {
    if (f.startsWith(SELF) || f === "package-lock.json") continue;
    let text;
    try {
      const p = join(root, f);
      if (statSync(p).size > 2_000_000) continue;
      const buf = readFileSync(p);
      if (buf.includes(0)) continue;
      text = buf.toString("utf8");
    } catch {
      continue;
    }
    text.split("\n").forEach((line, i) => {
      for (const [rule, re] of RULES) if (re.test(line)) hits.push({ file: f, line: i + 1, rule });
    });
  }
  return hits;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const hits = findSecretLiterals({ root });
  if (hits.length) {
    console.error(
      `Secret-looking literals found (${hits.length}). Build them from parts at runtime:`,
    );
    for (const h of hits) console.error(`  - ${h.file}:${h.line} (${h.rule})`);
    process.exit(1);
  }
  console.log("No secret-looking literals.");
}
