import { execFile } from "node:child_process";
import { ToolInputError } from "./registry";

export interface CommandResult {
  /** Exit code, or null when the process was killed (timeout, abort, output cap). */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Output hit the buffer cap and was cut. */
  truncated: boolean;
}

export interface CommandOptions {
  cwd: string;
  /** The child's whole environment. Nothing is inherited. */
  env: Record<string, string>;
  timeoutMs: number;
  maxBuffer: number;
  signal?: AbortSignal;
}

/** Runs a program without a shell. Injected so tests can capture argv instead of spawning. */
export type CommandRunner = (
  file: string,
  args: string[],
  opts: CommandOptions,
) => Promise<CommandResult>;

export const nodeCommandRunner: CommandRunner = (file, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: opts.timeoutMs,
        maxBuffer: opts.maxBuffer,
        encoding: "utf8",
        windowsHide: true,
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
      (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout, stderr, timedOut: false, truncated: false });
        const e = err as NodeJS.ErrnoException & {
          killed?: boolean;
          code?: string | number;
          signal?: string;
        };
        if (e.code === "ENOENT")
          return reject(new ToolInputError(`${file} is not installed or not on PATH`));
        if (e.name === "AbortError")
          return reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        const truncated = e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        resolve({
          code: typeof e.code === "number" ? e.code : null,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          timedOut: e.killed === true && !truncated && e.signal === "SIGTERM",
          truncated,
        });
      },
    );
  });

/** The only environment variables child processes get. Secrets are never forwarded. */
export function minimalEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = { LANG: "C.UTF-8", LC_ALL: "C.UTF-8" };
  for (const k of ["PATH", "HOME", "TMPDIR"]) {
    const v = process.env[k];
    if (v) env[k] = v;
  }
  return { ...env, ...extra };
}

export const clipOutput = (s: string, max: number): string =>
  s.length > max ? `${s.slice(0, max)}\n[output truncated at ${max} characters]` : s;
