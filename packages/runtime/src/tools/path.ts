/**
 * Workspace path confinement. Every filesystem tool resolves its path through a `PathGuard`
 * built from the roots the gateway granted for this call.
 *
 * What is refused, and why:
 * - `..` segments (either separator): refused outright, even when they would stay inside.
 * - Symlink escapes: the path is canonicalised with realpath and the *real* path must sit inside a
 *   *real* root. A path that does not exist yet is resolved through its deepest existing ancestor.
 * - Dangling symlinks: realpath fails on them, so the walk-up would otherwise "create" a file at
 *   the link's target. They are refused.
 * - Prefix tricks (`/work/proj` vs `/work/project`): containment uses `path.relative`, never
 *   string prefixes.
 * - Case folding: on a case-insensitive filesystem (detected per root by probing an inode) paths
 *   are compared folded (and NFC-normalised); on a case-sensitive one they are compared exactly,
 *   so `/ROOT` never matches `/root` there.
 * - Device files, FIFOs, sockets: `openChecked` only returns regular files.
 * - Races: files are opened with O_NOFOLLOW on the already-resolved real path, and on Linux the
 *   open descriptor is re-checked through /proc/self/fd. A concurrent attacker who can swap a
 *   *directory* for a symlink between the check and the open is not fully stopped; the container
 *   sandbox is the real defence there (see README).
 */
import { constants as C } from "node:fs";
import { lstat, open, realpath, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export class PathDeniedError extends Error {
  override readonly name = "PathDeniedError";
}

interface StatLike {
  dev: number | bigint;
  ino: number | bigint;
  isSymbolicLink(): boolean;
}

/** The filesystem surface the guard needs; tests substitute a fake to simulate other filesystems. */
export interface PathFs {
  realpath(p: string): Promise<string>;
  lstat(p: string): Promise<StatLike>;
  stat(p: string): Promise<StatLike>;
}

export const nodePathFs: PathFs = {
  realpath: (p) => realpath(p),
  lstat: (p) => lstat(p),
  stat: (p) => stat(p),
};

const code = (e: unknown): string | undefined => (e as { code?: string } | null)?.code;

export interface ResolvedPath {
  /** Canonical absolute path (for a not-yet-existing path: real ancestor plus the new tail). */
  real: string;
  /** The real root that contains it. */
  root: string;
  /** Path relative to that root, "" for the root itself, always with "/" separators. */
  rel: string;
  /** False when the final path (or part of it) does not exist yet. */
  exists: boolean;
}

const swapCase = (s: string): string =>
  [...s].map((ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase())).join("");

/**
 * Code points HFS+ ignores when it compares names, so `.g\u200cit` is `.git` there (the same list
 * git's own `is_hfs_dotgit` skips).
 */
const HFS_IGNORABLE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

/**
 * Does any segment of `p` name a git directory? `.git` holds a repository's config (remotes,
 * hooks, filters), so no tool may write there or move something into it (findings F6, F20).
 * Names are folded the way the filesystems that treat them as one name fold them: case, trailing
 * dots and spaces, an NTFS stream suffix (`.git::$INDEX_ALLOCATION`), the code points HFS+
 * ignores, and the NTFS short name `git~1`.
 */
export function hasGitSegment(p: string): boolean {
  return p.split(/[\\/]+/).some((seg) => {
    const folded = seg.replace(HFS_IGNORABLE, "").split(":")[0] as string;
    const name = folded.replace(/[. ]+$/, "").toLowerCase();
    return name === ".git" || name === "git~1";
  });
}

export class PathGuard {
  private constructor(
    readonly roots: readonly string[],
    private readonly fs: PathFs,
    private readonly insensitive: ReadonlyMap<string, boolean>,
  ) {}

  /** Canonicalise the roots and probe their case sensitivity. Roots must be absolute directories. */
  static async create(
    rawRoots: readonly string[] | undefined,
    fs: PathFs = nodePathFs,
  ): Promise<PathGuard> {
    if (!rawRoots || rawRoots.length === 0)
      throw new PathDeniedError("no filesystem roots were granted for this call");
    const roots: string[] = [];
    const insensitive = new Map<string, boolean>();
    for (const r of rawRoots) {
      if (typeof r !== "string" || !isAbsolute(r) || r.includes("\0"))
        throw new PathDeniedError("a granted root is not an absolute path");
      let real: string;
      try {
        real = await fs.realpath(r);
      } catch {
        throw new PathDeniedError("a granted root does not exist");
      }
      if (!roots.includes(real)) roots.push(real);
      insensitive.set(real, await probeCaseInsensitive(real, fs));
    }
    return new PathGuard(roots, fs, insensitive);
  }

  /** Resolve a model-supplied path. Relative paths are taken from the first root. */
  async resolve(requested: unknown): Promise<ResolvedPath> {
    if (typeof requested !== "string" || requested.length === 0 || requested.length > 4096)
      throw new PathDeniedError("path must be a non-empty string");
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(requested))
      throw new PathDeniedError("path contains control characters");
    if (requested.split(/[\\/]/).some((seg) => seg === ".."))
      throw new PathDeniedError("path must not contain '..'");

    const candidate = isAbsolute(requested)
      ? resolve(requested)
      : resolve(this.roots[0] as string, requested);
    const { real, exists } = await this.canonical(candidate);
    for (const root of this.roots) {
      const rel = this.within(root, real);
      if (rel !== undefined) return { real, root, rel, exists };
    }
    throw new PathDeniedError("path is outside the allowed roots");
  }

  /** Containment test on canonical paths. Returns the relative path, or undefined if outside. */
  private within(root: string, real: string): string | undefined {
    const fold = this.insensitive.get(root) === true;
    const f = (s: string) => (fold ? s.normalize("NFC").toLowerCase() : s);
    const rel = relative(f(root), f(real));
    if (rel === "") return "";
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
    // Display and prefix matching only; I/O always uses the canonical `real` path. When folding,
    // `rel` is lower case, so take the segments from `real` itself: a rule such as "Downloads/"
    // must still match the way the path is really spelled. Folding never adds or removes a
    // separator, so the root's segment count says where the tail starts.
    if (fold) {
      const skip = root.split(sep).filter(Boolean).length;
      return real.split(sep).filter(Boolean).slice(skip).join("/");
    }
    return rel.split(sep).join("/");
  }

  /** realpath of the deepest existing ancestor plus the not-yet-existing tail. */
  private async canonical(candidate: string): Promise<{ real: string; exists: boolean }> {
    let cur = candidate;
    const tail: string[] = [];
    for (;;) {
      try {
        const real = await this.fs.realpath(cur);
        return {
          real: tail.length ? join(real, ...tail.reverse()) : real,
          exists: tail.length === 0,
        };
      } catch (e) {
        const c = code(e);
        if (c === "ELOOP") throw new PathDeniedError("symbolic link loop");
        if (c === "ENOTDIR") throw new PathDeniedError("a path component is not a directory");
        if (c !== "ENOENT") throw new PathDeniedError("path cannot be resolved");
      }
      // realpath said ENOENT. If lstat succeeds, `cur` is a symlink whose target is missing.
      let dangling = false;
      try {
        await this.fs.lstat(cur);
        dangling = true;
      } catch (e) {
        if (code(e) !== "ENOENT") throw new PathDeniedError("path cannot be resolved");
      }
      if (dangling) throw new PathDeniedError("path is a dangling symbolic link");
      const parent = dirname(cur);
      if (parent === cur) throw new PathDeniedError("path has no existing ancestor");
      tail.push(basename(cur));
      cur = parent;
    }
  }

  /** True when a canonical absolute path is inside some root. */
  contains(real: string): boolean {
    return this.roots.some((r) => this.within(r, real) !== undefined);
  }
}

/** Is the filesystem holding `dir` case-insensitive? Probes the same inode under a case-swapped name. */
export async function probeCaseInsensitive(dir: string, fs: PathFs): Promise<boolean> {
  // Find the last component that has letters to swap; walk up if the root's own name has none.
  let p = dir;
  for (let i = 0; i < 16 && p !== dirname(p); i++) {
    const name = basename(p);
    const swapped = swapCase(name);
    if (swapped !== name) {
      try {
        const [a, b] = await Promise.all([fs.stat(p), fs.stat(join(dirname(p), swapped))]);
        return a.ino === b.ino && a.dev === b.dev;
      } catch {
        return false;
      }
    }
    p = dirname(p);
  }
  return false;
}

/**
 * Open an already-resolved real path for use. Refuses anything that is not a regular file and
 * (on Linux) re-verifies where the descriptor really points.
 */
export async function openChecked(
  guard: PathGuard,
  real: string,
  flags: number,
  mode = 0o644,
): Promise<FileHandle> {
  // O_NONBLOCK so opening a FIFO cannot hang; O_NOFOLLOW so a swapped-in final symlink is refused.
  const fh = await open(real, flags | C.O_NOFOLLOW | C.O_NONBLOCK, mode);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new PathDeniedError("not a regular file");
    if (process.platform === "linux") {
      let actual: string | undefined;
      try {
        actual = await realpath(`/proc/self/fd/${fh.fd}`);
      } catch {
        actual = undefined; // /proc unavailable: best effort only
      }
      if (actual !== undefined && !guard.contains(actual))
        throw new PathDeniedError("path is outside the allowed roots");
    }
    return fh;
  } catch (e) {
    await fh.close().catch(() => {});
    throw e;
  }
}
