import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalJson, sha256Hex, type SkillManifest } from "@hades/schemas";
import { parseSkillMd, type CodecMode } from "./codec";
import { SkillError } from "./errors";

/** The signature lives inside the skill directory but is not covered by the content hash. */
export const SIGNATURE_FILE = "SKILL.sig.json";
export const SKILL_FILE = "SKILL.md";

/** One file of a skill, by POSIX relative path. */
export interface SkillFile {
  path: string;
  bytes: Uint8Array;
}

export interface SkillLimits {
  maxFileBytes: number;
  maxTotalBytes: number;
  maxFiles: number;
  maxDepth: number;
}

export const DEFAULT_LIMITS: SkillLimits = {
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024,
  maxFiles: 512,
  maxDepth: 8,
};

/**
 * Path segments must be plain names: no separators, no control characters, no `.`/`..`.
 * Backslashes are refused so a skill cannot mean different files on Windows and POSIX.
 */
// eslint-disable-next-line no-control-regex
const BAD_SEGMENT = /[\\/\u0000-\u001f\u007f]/;
function checkSegment(seg: string, rel: string): void {
  if (seg === "" || seg === "." || seg === ".." || BAD_SEGMENT.test(seg)) {
    throw new SkillError("bad-path", `refusing path ${JSON.stringify(rel)}`);
  }
}

/**
 * Read every file of a skill directory without following symlinks. Symlinks, devices, sockets
 * and FIFOs are refused, not skipped: a skill that contains one is not installable at all.
 */
export async function readSkillFiles(
  dir: string,
  limits: SkillLimits = DEFAULT_LIMITS,
): Promise<SkillFile[]> {
  const top = await lstat(dir).catch(() => undefined);
  if (!top) throw new SkillError("not-found", "skill directory does not exist");
  if (top.isSymbolicLink()) throw new SkillError("symlink-refused", "skill directory is a symlink");
  if (!top.isDirectory()) throw new SkillError("not-found", "skill path is not a directory");

  const out: SkillFile[] = [];
  let total = 0;
  const walk = async (abs: string, rel: string, depth: number): Promise<void> => {
    if (depth > limits.maxDepth) throw new SkillError("bad-path", "skill directory is too deep");
    const entries = await readdir(abs);
    entries.sort();
    for (const name of entries) {
      const childRel = rel ? `${rel}/${name}` : name;
      checkSegment(name, childRel);
      const childAbs = join(abs, name);
      const st = await lstat(childAbs);
      if (st.isSymbolicLink()) {
        throw new SkillError("symlink-refused", `symlink ${JSON.stringify(childRel)}`);
      }
      if (st.isDirectory()) {
        await walk(childAbs, childRel, depth + 1);
        continue;
      }
      if (!st.isFile()) {
        throw new SkillError("unsupported-file-type", `not a regular file: ${childRel}`);
      }
      if (st.size > limits.maxFileBytes) {
        throw new SkillError("file-too-large", `${childRel} exceeds ${limits.maxFileBytes} bytes`);
      }
      if (out.length + 1 > limits.maxFiles) {
        throw new SkillError("too-many-files", `more than ${limits.maxFiles} files`);
      }
      const bytes = new Uint8Array(await readFile(childAbs));
      // Re-check after reading: the size can change between lstat and read.
      if (bytes.byteLength > limits.maxFileBytes) {
        throw new SkillError("file-too-large", `${childRel} exceeds ${limits.maxFileBytes} bytes`);
      }
      total += bytes.byteLength;
      if (total > limits.maxTotalBytes) {
        throw new SkillError("skill-too-large", `skill exceeds ${limits.maxTotalBytes} bytes`);
      }
      out.push({ path: childRel, bytes });
    }
  };
  await walk(dir, "", 0);
  return sortFiles(out);
}

const byPath = (a: { path: string }, b: { path: string }): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

export const sortFiles = (files: SkillFile[]): SkillFile[] => [...files].sort(byPath);

/**
 * Content hash of a skill: sha256 of the canonical JSON listing of every file (path and
 * sha256 of its bytes), sorted by path, excluding only the signature file. Any byte change,
 * rename, addition or removal changes it; the order files are supplied in does not.
 */
export function computeContentHash(files: readonly SkillFile[]): string {
  const seen = new Set<string>();
  const listing: [string, string][] = [];
  for (const f of files) {
    if (seen.has(f.path)) throw new SkillError("bad-path", `duplicate path ${f.path}`);
    seen.add(f.path);
    f.path.split("/").forEach((s) => checkSegment(s, f.path));
    if (f.path === SIGNATURE_FILE) continue;
    listing.push([f.path, sha256Hex(f.bytes)]);
  }
  listing.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return sha256Hex(canonicalJson({ format: "hades-skill-content/1", files: listing }));
}

/** A skill read and validated from files: manifest, body, every file and the content hash. */
export interface LoadedSkill {
  manifest: SkillManifest;
  body: string;
  /** 1-based line of the body's first line in SKILL.md. */
  bodyStartLine: number;
  files: SkillFile[];
  contentHash: string;
  warnings: string[];
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

export function decodeUtf8(bytes: Uint8Array, path: string): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new SkillError("bad-front-matter", `${path} is not valid UTF-8`);
  }
}

/** Build a LoadedSkill from an in-memory file set (used by the registry and tests). */
export function loadSkillFromFiles(
  files: readonly SkillFile[],
  opts: { mode?: CodecMode } = {},
): LoadedSkill {
  const sorted = sortFiles([...files]);
  const md = sorted.find((f) => f.path === SKILL_FILE);
  if (!md) throw new SkillError("missing-skill-md", "skill has no SKILL.md at its root");
  const parsed = parseSkillMd(decodeUtf8(md.bytes, SKILL_FILE), opts);
  return {
    manifest: parsed.manifest,
    body: parsed.body,
    bodyStartLine: parsed.bodyStartLine,
    files: sorted,
    contentHash: computeContentHash(sorted),
    warnings: parsed.warnings,
  };
}

export async function loadSkillDir(
  dir: string,
  opts: { mode?: CodecMode; limits?: SkillLimits } = {},
): Promise<LoadedSkill> {
  return loadSkillFromFiles(await readSkillFiles(dir, opts.limits), opts);
}

export async function contentHashOfDir(dir: string, limits?: SkillLimits): Promise<string> {
  return computeContentHash(await readSkillFiles(dir, limits));
}
