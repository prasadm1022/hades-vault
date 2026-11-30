import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";

export interface LocateOptions {
  /** Where PATH comes from. Default: this process's environment. */
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
}

const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

async function executableFile(path: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Find an executable by name on PATH, as an absolute path. Only absolute PATH entries count: an
 * empty or relative entry means "the current directory", which would let a file planted in a
 * repository stand in for the CLI. Names are plain file names, never paths. On Windows only `.exe`
 * and `.com` count: `.cmd` and `.bat` shims need a shell, which this package never uses.
 */
export async function locateCli(
  names: readonly string[],
  o: LocateOptions = {},
): Promise<string | undefined> {
  const env = o.env ?? process.env;
  const platform = o.platform ?? process.platform;
  const dirs = (env.PATH ?? env.Path ?? "")
    .split(delimiter)
    .filter((d) => d !== "" && isAbsolute(d));
  const exts = platform === "win32" ? [".exe", ".com"] : [""];
  for (const name of names) {
    if (!NAME_RE.test(name)) continue;
    for (const dir of dirs)
      for (const ext of exts) {
        const candidate = join(dir, `${name}${ext}`);
        if (await executableFile(candidate, platform)) return candidate;
      }
  }
  return undefined;
}
