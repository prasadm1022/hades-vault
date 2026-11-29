// License policy checks (see knowledge/policies/license-and-reuse.md).
// Fails on: copyleft SPDX ids in code, GPL/AGPL license texts, vendored code without ORIGIN.json,
// skills without a permissive per-skill license, and copyleft-only dependencies in node_modules.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";

export const PERMISSIVE = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "0BSD",
  "CC0-1.0",
  "Unlicense",
  "MIT OR Apache-2.0",
  "Apache-2.0 OR MIT",
]);
const COPYLEFT_ID = /SPDX-License-Identifier:\s*[^\n]*\b(AGPL|GPL|LGPL|SSPL|BUSL|CC-BY-NC)/i;
const COPYLEFT_TEXT = /GNU (GENERAL|AFFERO GENERAL|LESSER GENERAL) PUBLIC LICENSE/i;
// Prose that merely discusses licenses.
const PROSE_DIRS = [
  "knowledge/",
  "tickets/",
  "docs/",
  ".claude/",
  "README.md",
  "CONTRIBUTING.md",
  "scripts/check-license",
];

function listFiles(root) {
  try {
    const out = execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    return out.split("\0").filter(Boolean);
  } catch {
    const acc = [];
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name === ".git") continue;
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else acc.push(relative(root, p).split(sep).join("/"));
      }
    };
    walk(root);
    return acc;
  }
}

function readText(path) {
  try {
    if (statSync(path).size > 1_000_000) return null;
    const buf = readFileSync(path);
    if (buf.includes(0)) return null;
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

function frontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return null;
  try {
    return parseYaml(m[1]);
  } catch {
    return null;
  }
}

export function checkLicenses({ root = process.cwd() } = {}) {
  const problems = [];
  const files = listFiles(root).filter((f) => existsSync(join(root, f)));
  const isProse = (f) => PROSE_DIRS.some((p) => f.startsWith(p));

  for (const f of files) {
    const text = readText(join(root, f));
    if (text === null) continue;
    const base = f.split("/").pop() ?? f;
    if (!isProse(f) && COPYLEFT_ID.test(text)) {
      problems.push(`${f}: copyleft SPDX identifier in a code or data file`);
    }
    if (/^(LICENSE|COPYING|LICENCE)/i.test(base) && COPYLEFT_TEXT.test(text)) {
      problems.push(
        `${f}: copyleft license text; copyleft code must run as a separate pinned sidecar, never vendored`,
      );
    }
    if (f.endsWith("/SKILL.md") && (f.startsWith("packages/packs/") || f.startsWith("packs/"))) {
      const fm = frontMatter(text);
      const lic = fm && typeof fm.license === "string" ? fm.license.trim() : "";
      if (!PERMISSIVE.has(lic))
        problems.push(
          `${f}: skill needs a permissive per-skill "license:" (found "${lic || "none"}")`,
        );
    }
  }

  // Vendored third-party code needs provenance and a permissive license.
  const vendorRoots = new Set();
  for (const f of files) {
    const m = /^((?:packages\/[^/]+\/)?third_party\/[^/]+)\//.exec(f);
    if (m) vendorRoots.add(m[1]);
  }
  for (const v of vendorRoots) {
    const originPath = join(root, v, "ORIGIN.json");
    if (!existsSync(originPath)) {
      problems.push(`${v}: vendored code without ORIGIN.json`);
      continue;
    }
    let origin;
    try {
      origin = JSON.parse(readFileSync(originPath, "utf8"));
    } catch {
      problems.push(`${v}/ORIGIN.json: invalid JSON`);
      continue;
    }
    for (const k of ["name", "url", "commit", "license", "mode"]) {
      if (!origin[k]) problems.push(`${v}/ORIGIN.json: missing "${k}"`);
    }
    if (origin.license && !PERMISSIVE.has(origin.license)) {
      problems.push(
        `${v}/ORIGIN.json: license "${origin.license}" is not on the permissive allowlist`,
      );
    }
    if (
      !files.some(
        (f) =>
          f.startsWith(`${v}/`) &&
          /^(LICENSE|COPYING|LICENCE|NOTICE)/i.test(f.split("/").pop() ?? ""),
      )
    ) {
      problems.push(`${v}: keep the upstream LICENSE or NOTICE file next to vendored code`);
    }
  }

  // Dependencies actually installed.
  const nm = join(root, "node_modules");
  if (existsSync(nm)) {
    const pkgDirs = [];
    for (const e of readdirSync(nm, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      if (e.name.startsWith("@")) {
        for (const s of readdirSync(join(nm, e.name), { withFileTypes: true }))
          pkgDirs.push(join(nm, e.name, s.name));
      } else pkgDirs.push(join(nm, e.name));
    }
    for (const d of pkgDirs) {
      const pj = join(d, "package.json");
      if (!existsSync(pj)) continue;
      let meta;
      try {
        meta = JSON.parse(readFileSync(pj, "utf8"));
      } catch {
        continue;
      }
      if (meta.name?.startsWith("@hades/")) continue;
      let lic =
        meta.license ??
        (Array.isArray(meta.licenses)
          ? meta.licenses.map((l) => l.type).join(" OR ")
          : meta.licenses?.type);
      if (typeof lic === "object" && lic) lic = lic.type;
      if (typeof lic !== "string") continue;
      const copyleft =
        /(AGPL|GPL|SSPL|BUSL)/i.test(lic) && !/LGPL/i.test(lic.replace(/AGPL/gi, ""));
      const lgpl = /LGPL/i.test(lic);
      const alt = /(MIT|Apache|BSD|ISC|0BSD|Unlicense|CC0)/i.test(lic);
      if ((copyleft || lgpl) && !alt) {
        problems.push(
          `node_modules/${relative(nm, d).split(sep).join("/")}: dependency license "${lic}" is copyleft-only`,
        );
      }
    }
  }
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const problems = checkLicenses({ root });
  if (problems.length) {
    console.error(`License check failed (${problems.length}):`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log("License check passed.");
}
