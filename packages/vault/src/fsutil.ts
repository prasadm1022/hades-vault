/**
 * Crash-safe file writes: write a temp file in the same directory, fsync it, rename over the
 * target, fsync the directory. A crash leaves either the old file or the new one, plus at worst
 * a stray `.tmp-*` file that `removeStaleTemps` cleans up.
 */
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
  chmodSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

export const TEMP_PREFIX = ".tmp-";
const isWindows = process.platform === "win32";

/** Test seam: lets a test simulate a crash between the temp write and the rename. */
export interface AtomicWriteHooks {
  beforeRename?: (tempPath: string) => void;
}

export function ensureDir(path: string, mode = 0o700): void {
  mkdirSync(path, { recursive: true, mode });
  if (!isWindows) chmodSync(path, mode);
}

function fsyncDir(dir: string): void {
  if (isWindows) return; // Directories cannot be opened for fsync on Windows.
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function atomicWriteFile(
  path: string,
  data: Uint8Array | string,
  opts: { mode?: number; hooks?: AtomicWriteHooks } = {},
): void {
  const dir = dirname(path);
  const tmp = join(dir, `${TEMP_PREFIX}${basename(path)}-${randomBytes(6).toString("hex")}`);
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  // "wx": never follow or clobber an existing file at the temp path.
  const fd = openSync(tmp, "wx", opts.mode ?? 0o600);
  try {
    let off = 0;
    while (off < buf.byteLength) off += writeSync(fd, buf, off, buf.byteLength - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  // A throwing hook stands in for a crash, so it deliberately leaves the temp file behind.
  opts.hooks?.beforeRename?.(tmp);
  try {
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  fsyncDir(dir);
}

/** Removes temp files left behind by an interrupted atomic write. Returns how many. */
export function removeStaleTemps(dir: string): number {
  let n = 0;
  for (const name of readdirSync(dir)) {
    if (name.startsWith(TEMP_PREFIX)) {
      rmSync(join(dir, name), { force: true });
      n++;
    }
  }
  return n;
}
