// Pre-release audit (HV-121): looks in the tracked files and in git history for secrets, private terms,
// paths that belong to the machine that built this and email addresses nobody meant to publish.
//
//   node scripts/audit.mjs [tree|history|all]
//   HADES_AUDIT_PRIVATE="a@b.example,some-company" node scripts/audit.mjs
//
// It says where a finding is and which rule matched, never what the matched text was, so its output is
// safe to paste into a ticket. The private terms come from the environment because they must not be
// written down in the repository this script checks.
//
// What it does not do: it does not read binary files, it is a pattern match (a secret that matches no
// rule is not found) and it cannot tell a real credential from a documentation example. Treat a clean run
// as "nothing the rules know about", not as "nothing".
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RULES as SECRET_RULES } from "./check-secret-literals.mjs";

/** Home folder names that stand for "somebody" in an example, not for a person. */
export const GENERIC_HOMES = new Set([
  "user",
  "me",
  "someone",
  "you",
  "name",
  "username",
  "alice",
  "bob",
  "example",
  "runner",
  "node",
]);

/** Domains that cannot reach a person: reserved for examples and tests, or the code host's own. */
const PLACEHOLDER_DOMAIN =
  /(^|\.)example(\.[a-z]+)?$|\.(invalid|test|example)$|^localhost$|(^|\.)github\.com$|(^|\.)anthropic\.com$/;

/** Files that carry other people's notices as they wrote them, copyright holders' addresses included. */
const NOTICE_FILES = [/^THIRD_PARTY_NOTICES\.md$/, /^third_party\//, /^LICENSE$/];

const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;

/** Paths that name a particular machine or person. The capture, where there is one, is the home name. */
const PATH_RULES = [
  ["sandbox-path", /\/tmp\/claude/],
  ["windows-user-path", /\b[A-Za-z]:\\Users\\([^\\\s"'`]+)/],
  ["mac-user-path", /\/Users\/([A-Za-z0-9._-]+)\//],
  ["linux-home-path", /\/home\/([a-z_][a-z0-9._-]*)\//],
];

const MAX_FILE = 2_000_000;

const git = (root, args, opts = {}) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 30,
    stdio: ["ignore", "pipe", "ignore"],
    ...opts,
  });

/** Private terms from the environment: comma separated, trimmed, lower-cased, empties dropped. */
export function privateTermsFromEnv(env = process.env) {
  return (env.HADES_AUDIT_PRIVATE ?? "")
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
}

/** Rule names that match one line. Pure, so the tree scan and the history scan share it. */
function secretRules(line) {
  const out = [];
  for (const [rule, re] of SECRET_RULES) if (re.test(line)) out.push(rule);
  return out;
}

function mentionsPrivate(line, terms) {
  const low = line.toLowerCase();
  return terms.some((t) => low.includes(t));
}

/**
 * Every finding in the tracked files: `{ file, line, rule }`. `rule` is one of the secret rules, `private`,
 * `email`, or a path rule. `roots` are absolute paths that must not appear (the checkout itself).
 */
export function scanTree({ root, privateTerms = [], files, roots } = {}) {
  const abs = roots ?? [...new Set([root, safeReal(root)])].filter((p) => p && p.length > 6);
  const list = files ?? git(root, ["ls-files", "-z"]).split("\0").filter(Boolean);
  const findings = [];
  for (const file of list) {
    let text;
    try {
      const p = resolve(root, file);
      if (statSync(p).size > MAX_FILE) continue;
      const buf = readFileSync(p);
      if (buf.includes(0)) continue;
      text = buf.toString("utf8");
    } catch {
      continue;
    }
    const notice = NOTICE_FILES.some((re) => re.test(file));
    const lockfile = file === "package-lock.json";
    text.split("\n").forEach((line, i) => {
      const at = (rule) => findings.push({ file, line: i + 1, rule });
      if (!lockfile) for (const rule of secretRules(line)) at(rule);
      if (mentionsPrivate(line, privateTerms)) at("private");
      if (lockfile) return;
      for (const [rule, re] of PATH_RULES) {
        const m = re.exec(line);
        if (!m) continue;
        if (m[1] !== undefined && GENERIC_HOMES.has(m[1].toLowerCase())) continue;
        at(rule);
      }
      if (abs.some((r) => line.includes(r))) at("checkout-path");
      if (!notice)
        for (const m of line.matchAll(EMAIL)) {
          // `scheme://user:pass@host` and `scheme://host@other` are URLs with credentials, not mailboxes.
          if (/:\/\/\S*$/.test(line.slice(0, m.index))) continue;
          if (!PLACEHOLDER_DOMAIN.test((m[1] ?? "").toLowerCase())) at("email");
        }
    });
  }
  return dedupe(findings, (f) => `${f.file}:${f.line}:${f.rule}`);
}

function safeReal(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function dedupe(list, key) {
  const seen = new Set();
  return list.filter((x) => {
    const k = key(x);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Every finding in history, `{ commit, file, rule, pushed }`. It reads the lines each commit added (a
 * line that was added and then removed is still in history) and every commit's author, committer and
 * message. `pushed` says whether the commit is reachable from a remote-tracking ref: those cannot be
 * changed and are reported, not failed on. A clone often tracks only the default branch, so fetch the
 * rest first (`git fetch origin '+refs/heads/*:refs/remotes/origin/*'`) or `pushed` undercounts.
 */
export function scanHistory({ root, privateTerms = [] } = {}) {
  const remote = new Set(git(root, ["rev-list", "--remotes"]).split("\n").filter(Boolean));
  const findings = [];
  const add = (commit, file, rule) =>
    findings.push({ commit, file, rule, pushed: remote.has(commit) });

  // Identity and message of every commit.
  const meta = git(root, ["log", "--all", "--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e"]);
  for (const rec of meta.split("\x1e")) {
    const [sha, ...rest] = rec.replace(/^\n/, "").split("\x1f");
    if (!sha) continue;
    const text = rest.join("\n");
    for (const rule of secretRules(text)) add(sha, "(commit message)", rule);
    if (mentionsPrivate(text, privateTerms)) add(sha, "(author or message)", "private");
  }

  // The lines each commit added.
  const diff = git(root, [
    "log",
    "--all",
    "-p",
    "-U0",
    "--no-color",
    "--no-ext-diff",
    "--format=@@COMMIT %H",
  ]);
  let commit = "";
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@COMMIT ")) {
      commit = line.slice(9);
      continue;
    }
    if (line.startsWith("+++ ")) {
      file = line.startsWith("+++ b/") ? line.slice(6) : "";
      continue;
    }
    if (!line.startsWith("+") || !file || file === "package-lock.json") continue;
    for (const rule of secretRules(line)) add(commit, file, rule);
    if (mentionsPrivate(line, privateTerms)) add(commit, file, "private");
  }
  return dedupe(findings, (f) => `${f.commit}:${f.file}:${f.rule}`);
}

/** One line per finding, no matched text. */
export function format(tree, history) {
  const lines = [];
  for (const f of tree) lines.push(`  tree     ${f.file}:${f.line}  ${f.rule}`);
  for (const f of history)
    lines.push(
      `  history  ${f.commit.slice(0, 7)} ${f.file}  ${f.rule}  ${f.pushed ? "(already on the remote: cannot be changed)" : "(not pushed)"}`,
    );
  return lines;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const what = process.argv[2] ?? "all";
  if (!["tree", "history", "all"].includes(what)) {
    console.error("usage: audit.mjs [tree|history|all]");
    process.exit(2);
  }
  const privateTerms = privateTermsFromEnv();
  const tree = what === "history" ? [] : scanTree({ root, privateTerms });
  const history = what === "tree" ? [] : scanHistory({ root, privateTerms });
  const fatal = tree.length + history.filter((f) => !f.pushed).length;
  for (const l of format(tree, history)) console.log(l);
  console.log(
    `${what}: ${tree.length} in the tracked files, ${history.length} in history (${history.filter((f) => f.pushed).length} already public)` +
      (privateTerms.length
        ? `; ${privateTerms.length} private term(s) checked`
        : "; no private terms given (set HADES_AUDIT_PRIVATE)"),
  );
  if (fatal) {
    console.error(`Audit found ${fatal} thing(s) to fix. Nothing above shows the matched text.`);
    process.exit(1);
  }
  console.log("Audit clean.");
}
