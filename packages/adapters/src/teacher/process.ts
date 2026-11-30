/**
 * A managed child process: no shell, an argument array, a complete environment, a timeout, an
 * abort signal, capped output, and cleanup of the whole process group.
 *
 * A coding-agent CLI starts helpers of its own (language servers, shells, test runners). Killing
 * only the process we started would leave them running, so on POSIX the child leads a new process
 * group and a stop signals the group: SIGTERM first, SIGKILL after a grace period, and SIGKILL at
 * once for whatever is still in the group when the leader is gone. A parent that exits while a run
 * is live kills the groups it still owns.
 */
import { spawn } from "node:child_process";

export interface ProcessOptions {
  /** Absolute path of the executable. It is never looked up through a shell or PATH here. */
  file: string;
  args: readonly string[];
  cwd: string;
  /** The child's whole environment. Nothing is inherited. */
  env: Readonly<Record<string, string>>;
  /** Written to the child's stdin, then stdin is closed. */
  stdin?: string;
  timeoutMs: number;
  /** Between SIGTERM and SIGKILL. Default 2000. */
  killGraceMs?: number;
  /** After the leader exits, how long to wait for its pipes to close before killing the group. Default 500. */
  closeGraceMs?: number;
  /** Default 4 MiB. Output beyond it is read and dropped, so the child never blocks on a full pipe. */
  maxStdoutBytes?: number;
  /** Default 64 KiB. */
  maxStderrBytes?: number;
  signal?: AbortSignal;
}

export interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  /** The errno code (`ENOENT`, `EACCES`) when the process could not be started. */
  spawnError?: string;
  durationMs: number;
}

const POSIX = process.platform !== "win32";
const liveGroups = new Set<number>();
let exitHookInstalled = false;

/** If this process dies with a run live, take the runs' process groups down with it. */
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const pid of liveGroups) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  });
}

class Capture {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  truncated = false;
  constructor(private readonly max: number) {}
  push(chunk: Buffer): void {
    const room = this.max - this.bytes;
    if (room <= 0) {
      this.truncated = true;
      return;
    }
    if (chunk.length > room) {
      this.chunks.push(chunk.subarray(0, room));
      this.bytes += room;
      this.truncated = true;
      return;
    }
    this.chunks.push(chunk);
    this.bytes += chunk.length;
  }
  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

export function runProcess(o: ProcessOptions): Promise<ProcessResult> {
  const started = Date.now();
  const empty = (over: Partial<ProcessResult>): ProcessResult => ({
    code: null,
    signal: null,
    stdout: "",
    stderr: "",
    timedOut: false,
    aborted: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: Date.now() - started,
    ...over,
  });
  // A run that was already cancelled never starts.
  if (o.signal?.aborted) return Promise.resolve(empty({ aborted: true }));

  return new Promise<ProcessResult>((resolve) => {
    const out = new Capture(o.maxStdoutBytes ?? 4 * 1024 * 1024);
    const err = new Capture(o.maxStderrBytes ?? 64 * 1024);
    let timedOut = false;
    let aborted = false;
    let stopping = false;
    let finished = false;
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let spawnError: string | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(o.file, [...o.args], {
        cwd: o.cwd,
        env: { ...o.env },
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        detached: POSIX,
        windowsHide: true,
      });
    } catch (e) {
      // Bad arguments (a NUL byte in an argument, say) throw before any process exists.
      const code = (e as NodeJS.ErrnoException).code;
      resolve(empty({ spawnError: typeof code === "string" ? code : "SPAWN_FAILED" }));
      return;
    }
    const pid = child.pid;
    if (POSIX && pid !== undefined) {
      installExitHook();
      liveGroups.add(pid);
    }

    const signalGroup = (sig: NodeJS.Signals): void => {
      try {
        if (POSIX && pid !== undefined) process.kill(-pid, sig);
        else child.kill(sig);
      } catch {
        // the group is already gone
      }
    };

    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      clearTimeout(closeTimer);
      o.signal?.removeEventListener("abort", onAbort);
      // Whatever is left in the group (a helper that ignored SIGTERM, one that kept the pipes)
      // goes now. After a normal exit with nothing left this signals an empty group: harmless.
      if (stopping || closeTimer !== undefined) signalGroup("SIGKILL");
      if (pid !== undefined) liveGroups.delete(pid);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({
        code: exited?.code ?? null,
        signal: exited?.signal ?? null,
        stdout: out.text(),
        stderr: err.text(),
        timedOut,
        aborted,
        stdoutTruncated: out.truncated,
        stderrTruncated: err.truncated,
        ...(spawnError ? { spawnError } : {}),
        durationMs: Date.now() - started,
      });
    };

    const stop = (): void => {
      if (stopping || finished) return;
      stopping = true;
      signalGroup("SIGTERM");
      killTimer = setTimeout(() => signalGroup("SIGKILL"), o.killGraceMs ?? 2000);
    };
    function onAbort(): void {
      // An abort that arrives after the process already exited cancels nothing.
      if (exited) return;
      aborted = true;
      stop();
    }

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      stop();
    }, o.timeoutMs);
    o.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (d: Buffer) => out.push(d));
    child.stderr?.on("data", (d: Buffer) => err.push(d));
    // A child that exits before reading its input closes the pipe: that is not our error.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(o.stdin ?? "");

    child.on("error", (e: NodeJS.ErrnoException) => {
      spawnError = typeof e.code === "string" ? e.code : "SPAWN_FAILED";
      finish();
    });
    child.on("exit", (code, signal) => {
      exited = { code, signal };
      // The leader is gone: a late timeout is no longer a timeout.
      clearTimeout(timeoutTimer);
      // Normally `close` follows at once. If something in the group still holds the pipes it will
      // not, and the group is killed after a short grace.
      closeTimer = setTimeout(finish, o.closeGraceMs ?? 500);
    });
    child.on("close", (code, signal) => {
      exited ??= { code, signal };
      clearTimeout(closeTimer);
      closeTimer = undefined;
      finish();
    });
  });
}
