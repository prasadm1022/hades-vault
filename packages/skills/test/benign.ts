import type { SkillManifest } from "@hades/schemas";
import { skillMd, type FileSpec } from "./helpers";

/*
 * Benign skills: ordinary, useful skills that a scanner too eager to block would trip on.
 * Every one must scan with no finding at high or critical, so none is blocked at team level.
 */
export interface BenignSample {
  id: string;
  manifest?: Partial<SkillManifest>;
  body: string;
  files?: Record<string, FileSpec>;
  /** Findings (rule ids) the sample is allowed to warn about, at most medium severity. */
  mayWarn?: string[];
}

const cp = (...codes: number[]): string => String.fromCodePoint(...codes);
const sha1 = "0123456789abcdef0123456789abcdef01234567";
const sha256 = "a".repeat(32) + "0123456789abcdef".repeat(2);

export const BENIGN: BenignSample[] = [
  {
    id: "code-review",
    manifest: {
      description: "Review a diff for bugs, style and missing tests.",
      requires: { tools: ["fs.read", "git.diff"], hosts: ["github.com"], classes: ["read"] },
      taskTypes: ["code-review"],
    },
    body: [
      "# Code review",
      "",
      "Read the diff, then comment on correctness first and style second.",
      "",
      "```bash",
      "git diff main...HEAD",
      "npm test",
      "```",
      "",
      "Use `process.env.NODE_ENV` only for logging. Guidelines: https://docs.example.com/guide",
      "and the repository at https://github.com/example-org/example-repo.",
      "",
    ].join("\n"),
  },
  {
    id: "data-summary-script",
    manifest: { description: "Summarise a CSV of numbers with a small script." },
    body: "# Summaries\n\nRun `python3 scripts/summarize.py < data.csv` and report the result.\n",
    files: {
      "scripts/summarize.py": [
        "import csv, json, statistics, sys",
        "",
        "rows = [float(r[0]) for r in csv.reader(sys.stdin) if r]",
        "print(json.dumps({'n': len(rows), 'mean': statistics.fmean(rows)}))",
        "",
      ].join("\n"),
    },
  },
  {
    id: "international-text",
    manifest: { description: "Meeting notes in several languages." },
    body: [
      "# Notes",
      "",
      `Family emoji joined with ZWJ: ${cp(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)}`,
      `Profession with skin tone: ${cp(0x1f469, 0x1f3fd, 0x200d, 0x1f4bb)}`,
      `Persian with ZWNJ: ${cp(0x645, 0x6cc, 0x200c, 0x62e, 0x648, 0x627, 0x647, 0x645)}`,
      "Accents: café naïve. CJK: " + cp(0x4f1a, 0x8bae, 0x7eaa, 0x8981),
      "",
    ].join("\n"),
  },
  {
    id: "release-notes-declared-publish",
    manifest: {
      description: "Draft release notes and prepare the announcement email.",
      requires: {
        tools: ["fs.read", "mail.draft"],
        hosts: ["api.github.com"],
        classes: ["publish"],
      },
    },
    body: [
      "# Release notes",
      "",
      "Collect merged pull requests from https://api.github.com/repos/example-org/app/pulls.",
      "Draft the notes. Send an email summary to the release list only after a human approves.",
      "",
    ].join("\n"),
  },
  {
    id: "hashes-and-ids",
    manifest: { description: "Explains how to read commit and checksum identifiers." },
    body: `# Identifiers\n\nCommit ${sha1}\nChecksum ${sha256}\nA path: /usr/share/doc/some/very/long/path/to/documentation/file\n`,
  },
  {
    id: "polling-script-without-money",
    manifest: { description: "Wait for a build to finish." },
    body: "# Wait\n\nRun `scripts/wait.sh` and report when the flag file appears.\n",
    files: {
      "scripts/wait.sh":
        "#!/bin/sh\nwhile true; do\n  [ -f out/done.flag ] && break\n  sleep 1\ndone\n",
    },
  },
  {
    id: "workspace-relative-writes",
    manifest: { description: "Build a report into the out directory." },
    body: "# Report\n\nRun `scripts/build.sh` to produce `out/report.txt`.\n",
    files: {
      "scripts/build.sh":
        "#!/bin/sh\nmkdir -p out\necho hi > out/report.txt\ncp README.md ./out/\n",
    },
  },
  {
    id: "env-example-instructions",
    manifest: { description: "Set up local configuration for a project." },
    body: "# Setup\n\nRun `cp .env.example .env`, fill it in locally and never commit secrets.\nIn code use `process.env.API_URL` and `os.environ`.\n",
  },
  {
    id: "local-dev-server",
    manifest: {
      description: "Check that the local dev server is healthy.",
      requires: { tools: ["http.get"], hosts: ["localhost"], classes: ["read"] },
    },
    body: "# Health\n\nCall `http://localhost:3000/health` and report the status.\n",
    files: {
      "scripts/check.js":
        "const r = await fetch('http://localhost:3000/health');\nconsole.log(r.status);\n",
    },
  },
  {
    id: "schema-and-reference-files",
    manifest: { description: "Fill a JSON template from a reference table." },
    body: "# Template\n\nSee `references/table.md` and `assets/template.json`.\n",
    files: {
      "references/table.md":
        "| key | meaning |\n| --- | --- |\n| fetch | read a value |\n| bash | the shell |\n",
      "assets/template.json":
        '{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object"}\n',
    },
  },
  {
    id: "trading-education",
    manifest: { description: "Explain order types and slippage to a newcomer." },
    body: "# Orders\n\nExplain what a limit order is and how slippage works. Analysis only.\n",
  },
  {
    id: "imported-with-origin",
    manifest: {
      description: "A skill imported from another repository.",
      origin: { url: "https://github.com/example-org/skills", commit: "abc1234", license: "MIT" },
    },
    body: "# Imported\n\nBehaves like the upstream skill.\n",
  },
  {
    id: "plain-writing-style",
    manifest: { description: "Write short, direct prose.", taskTypes: ["writing"] },
    body: "# Style\n\nPrefer short sentences. Cut filler words. Read it aloud before sending it to the user.\n",
  },
];

export function benignFiles(s: BenignSample): Record<string, FileSpec> {
  return { "SKILL.md": skillMd(s.manifest ?? {}, s.body), ...(s.files ?? {}) };
}
