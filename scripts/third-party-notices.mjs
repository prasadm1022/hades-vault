// Writes THIRD_PARTY_NOTICES.md (see knowledge/policies/license-and-reuse.md).
//
// It lists, from files on disk and nothing else:
//   - every direct dependency of the root and of each workspace package, with the version and
//     license read from node_modules (production dependencies also get their license text);
//   - every vendored component under third_party/ or packages/<pkg>/third_party/, from its
//     ORIGIN.json and the upstream license file next to it.
// The output is deterministic (sorted, no dates) so a second run changes nothing.
//
// Usage:
//   node scripts/third-party-notices.mjs            write THIRD_PARTY_NOTICES.md
//   node scripts/third-party-notices.mjs --check    exit 1 if the file is missing or out of date
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const OUTPUT_FILE = "THIRD_PARTY_NOTICES.md";
const LICENSE_FILE = /^(licen[sc]e|copying|notice)(?![a-z])/i;
const MAX_LICENSE_BYTES = 64 * 1024;

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

const posix = (p) => p.split(sep).join("/");

/** The license of a package.json as one string; "UNKNOWN" when it declares none. */
export function licenseOf(meta) {
  let lic = meta?.license;
  if (lic && typeof lic === "object") lic = lic.type;
  if (typeof lic !== "string" || !lic.trim()) {
    const old = meta?.licenses;
    if (Array.isArray(old)) {
      lic = old
        .map((l) => (typeof l === "string" ? l : l?.type))
        .filter(Boolean)
        .join(" OR ");
    } else if (old && typeof old === "object") lic = old.type;
  }
  return typeof lic === "string" && lic.trim() ? lic.trim() : "UNKNOWN";
}

/** An https URL for the project, or "" when there is none that can be shown safely. */
export function projectUrl(meta) {
  let url = typeof meta?.homepage === "string" ? meta.homepage : "";
  if (!url) {
    const repo = meta?.repository;
    url = typeof repo === "string" ? repo : (repo?.url ?? "");
  }
  url = url
    .trim()
    .replace(/^git\+/, "")
    .replace(/^git:\/\//, "https://")
    .replace(/\.git$/, "");
  const short = /^(?:github:)?([\w.-]+\/[\w.-]+)$/.exec(url);
  if (short) url = `https://github.com/${short[1]}`;
  return /^https?:\/\/[^\s<>]+$/.test(url) ? url : "";
}

/** License, copying and notice files sitting in a directory, sorted by name. */
export function licenseFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    if (!LICENSE_FILE.test(name)) continue;
    const full = join(dir, name);
    try {
      if (!statSync(full).isFile() || statSync(full).size > MAX_LICENSE_BYTES) continue;
      const text = readFileSync(full, "utf8");
      if (text.includes("\0")) continue;
      out.push({
        file: name,
        text: text
          .replace(/\r\n?/g, "\n")
          .replace(/[ \t]+$/gm, "")
          .trim(),
      });
    } catch {
      // unreadable: left out, and the caller's output says no text was found
    }
  }
  return out;
}

/** Directories of the workspace packages named by the root `workspaces` globs (`dir/*` or `dir`). */
export function workspaceDirs(root) {
  const globs = readJson(join(root, "package.json"))?.workspaces ?? [];
  const dirs = [];
  for (const g of Array.isArray(globs) ? globs : []) {
    if (g.endsWith("/*")) {
      const base = join(root, g.slice(0, -2));
      if (!existsSync(base)) continue;
      for (const e of readdirSync(base, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (e.isDirectory() && existsSync(join(base, e.name, "package.json")))
          dirs.push(join(base, e.name));
      }
    } else if (existsSync(join(root, g, "package.json"))) dirs.push(join(root, g));
  }
  return dirs;
}

/**
 * Direct dependencies of the root and of every workspace package, resolved from node_modules.
 * `@hades/*` packages are this project's own and are skipped. An entry that cannot be resolved has
 * `version: null`; the caller decides what to do (the CLI refuses to write).
 */
export function collectDependencies(root) {
  const dirs = [root, ...workspaceDirs(root)];
  const found = new Map();
  for (const dir of dirs) {
    const meta = readJson(join(dir, "package.json"));
    if (!meta) continue;
    const owner = dir === root ? "root" : (meta.name ?? posix(relative(root, dir)));
    for (const [field, dev] of [
      ["dependencies", false],
      ["optionalDependencies", false],
      ["devDependencies", true],
    ]) {
      for (const name of Object.keys(meta[field] ?? {})) {
        if (name.startsWith("@hades/")) continue;
        const e = found.get(name) ?? { name, dev: true, usedBy: new Set(), dirs: [] };
        e.dev = e.dev && dev;
        e.usedBy.add(owner);
        e.dirs.push(dir);
        found.set(name, e);
      }
    }
  }
  const production = [];
  const development = [];
  for (const e of [...found.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    let pkgDir = null;
    let meta = null;
    for (const d of [...e.dirs, root]) {
      const candidate = join(d, "node_modules", e.name);
      meta = readJson(join(candidate, "package.json"));
      if (meta) {
        pkgDir = candidate;
        break;
      }
    }
    const entry = {
      name: e.name,
      version: typeof meta?.version === "string" ? meta.version : null,
      license: meta ? licenseOf(meta) : "UNKNOWN",
      url: meta ? projectUrl(meta) : "",
      usedBy: [...e.usedBy].sort(),
      licenseFiles: !e.dev && pkgDir ? licenseFiles(pkgDir) : [],
    };
    (e.dev ? development : production).push(entry);
  }
  return { production, development };
}

/** Vendored components, from `third_party/<name>/ORIGIN.json`. Invalid JSON is an error. */
export function collectVendored(root) {
  const bases = [
    join(root, "third_party"),
    ...workspaceDirs(root).map((d) => join(d, "third_party")),
  ];
  const out = [];
  for (const base of bases) {
    if (!existsSync(base)) continue;
    for (const e of readdirSync(base, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const dir = join(base, e.name);
      const originPath = join(dir, "ORIGIN.json");
      if (!e.isDirectory() || !existsSync(originPath)) continue;
      let origin;
      try {
        origin = JSON.parse(readFileSync(originPath, "utf8"));
      } catch {
        throw new Error(`${posix(relative(root, originPath))}: invalid JSON`);
      }
      const str = (v) => (typeof v === "string" ? v : "");
      const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
      out.push({
        dir: posix(relative(root, dir)),
        name: str(origin.name) || e.name,
        url: str(origin.url),
        commit: str(origin.commit),
        license: str(origin.license) || "UNKNOWN",
        mode: str(origin.mode),
        paths: list(origin.paths),
        localPaths: list(origin.localPaths),
        copiedAt: str(origin.copiedAt),
        changes: str(origin.changes),
        notes: str(origin.notes),
        licenseFiles: licenseFiles(dir),
      });
    }
  }
  return out.sort((a, b) => a.dir.localeCompare(b.dir));
}

/** A code fence longer than any run of backticks in the text, so the text cannot close it. */
function fenced(text) {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text}\n${fence}`;
}

const code = (s) => `\`${s}\``;
const codeList = (xs) => xs.map(code).join(", ");

/**
 * The text of THIRD_PARTY_NOTICES.md. Pure: the same input gives the same output, which is Markdown
 * that Prettier leaves alone (headings, plain lists and fenced blocks only; no tables).
 */
export function formatNotices({ production = [], development = [], vendored = [] }) {
  const lines = [];
  const out = (...l) => lines.push(...l);

  out(
    "# Third-party notices",
    "",
    "hades-vault is MIT licensed; see `LICENSE`. This file lists the third-party software the repository depends on or contains, with the notices their licenses ask us to keep. It is generated by `scripts/third-party-notices.mjs` from `package.json` files, `node_modules` and `third_party/**/ORIGIN.json`. Do not edit it by hand: change a dependency or vendored code, then run `node scripts/third-party-notices.mjs`. Add `--check` to see whether it is current.",
    "",
    "## Policy",
    "",
    "- Only permissive code (MIT, Apache-2.0, BSD, ISC and the other licenses on the allowlist) is copied or adapted into this repository. Its notices are kept and its provenance is recorded in an `ORIGIN.json` beside it.",
    "- Copyleft tools (GPL, AGPL, LGPL) run only as separate, pinned, unmodified processes and are never vendored. Code with no license is reference only.",
    "- The full rules are in `knowledge/policies/license-and-reuse.md`. `npm run check:license` enforces the parts a machine can check.",
    "",
    "## Vendored and adapted code",
    "",
  );

  if (vendored.length === 0) {
    out(
      "None. No code from another project has been copied or adapted into this repository, so there is no `third_party/` directory. This section lists every component that has an `ORIGIN.json`; it will fill in when one is added.",
      "",
    );
  } else {
    for (const v of vendored) {
      out(`### ${v.name}`, "", `- License: ${v.license}`);
      if (v.url) out(`- Source: <${v.url}>`);
      if (v.commit) out(`- Commit: ${code(v.commit)}`);
      if (v.mode) out(`- Mode: ${v.mode}`);
      out(`- Location: ${code(v.dir)}`);
      if (v.paths.length) out(`- Upstream paths: ${codeList(v.paths)}`);
      if (v.localPaths.length) out(`- Adapted code lives in: ${codeList(v.localPaths)}`);
      if (v.copiedAt) out(`- Copied on: ${v.copiedAt}`);
      if (v.changes) out(`- Changes: ${v.changes}`);
      if (v.notes) out(`- Notes: ${v.notes}`);
      out("");
      if (v.licenseFiles.length === 0)
        out("No upstream license file was found in this directory.", "");
      for (const f of v.licenseFiles) out(`Upstream ${code(f.file)}:`, "", fenced(f.text), "");
    }
  }

  out(
    "## Production dependencies",
    "",
    "Declared under `dependencies` by the root or a workspace package. The single-file bundle `dist/hades.mjs` can contain any of them, so each license text is reproduced here. Versions are the ones installed in `node_modules` when this file was generated, which matches `package-lock.json` after `npm ci`.",
    "",
  );
  if (production.length === 0) out("None.", "");
  for (const d of production) {
    out(`### ${d.name} ${d.version ?? "(not installed)"}`, "", `- License: ${d.license}`);
    if (d.url) out(`- Project: <${d.url}>`);
    out(`- Declared by: ${codeList(d.usedBy)}`, "");
    if (d.licenseFiles.length === 0) out("No license file was found in the installed package.", "");
    for (const f of d.licenseFiles) out(`${code(f.file)}:`, "", fenced(f.text), "");
  }

  out(
    "## Development dependencies",
    "",
    "Declared under `devDependencies`. They build, lint and test the project and are not part of the bundle or of a release.",
    "",
  );
  if (development.length === 0) out("None.", "");
  for (const d of development) {
    out(
      `- ${code(d.name)} ${d.version ?? "(not installed)"}: ${d.license}${d.url ? `, <${d.url}>` : ""}`,
    );
  }
  if (development.length) out("");

  out(
    "## Transitive dependencies",
    "",
    "Packages that the packages above depend on are not listed one by one. A CycloneDX software bill of materials for the production dependency tree, transitive packages included, is attached to each release by `.github/workflows/release.yml`.",
    "",
  );
  return `${lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd()}\n`;
}

/** Everything `main` needs, read from `root`. Throws when a direct dependency is not installed. */
export function generate(root) {
  const { production, development } = collectDependencies(root);
  const missing = [...production, ...development].filter((d) => d.version === null);
  if (missing.length) {
    throw new Error(
      `not installed: ${missing.map((d) => d.name).join(", ")}. Run \`npm ci\` first, so versions and licenses are read from disk.`,
    );
  }
  const unknown = production.filter((d) => d.license === "UNKNOWN");
  if (unknown.length) {
    throw new Error(`no license declared by: ${unknown.map((d) => d.name).join(", ")}`);
  }
  return formatNotices({ production, development, vendored: collectVendored(root) });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const target = join(root, OUTPUT_FILE);
  try {
    const text = generate(root);
    if (process.argv.includes("--check")) {
      const current = existsSync(target) ? readFileSync(target, "utf8") : null;
      if (current !== text) {
        console.error(
          `${OUTPUT_FILE} is ${current === null ? "missing" : "out of date"}; run: node scripts/third-party-notices.mjs`,
        );
        process.exit(1);
      }
      console.log(`${OUTPUT_FILE} is current.`);
    } else {
      writeFileSync(target, text);
      console.log(`wrote ${OUTPUT_FILE}`);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
