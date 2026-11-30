/**
 * Starting, finding, talking to and stopping vaultd. The daemon is this same program run as
 * `hades vault serve`: one bundled file is all that is installed, and the passphrase reaches it
 * on stdin (never argv or the environment). Nothing here holds a secret after the call returns.
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { ActionClass, type Grant } from "@hades/schemas";
import { Vault } from "@hades/vault";
import { API_VERSION, ConsoleClient, VaultClient, startVaultd } from "@hades/vaultd";
import type { HadesConfig, Paths } from "./config";
import type { CliContext } from "./context";
import { CliError, ExitCode } from "./exit";
import {
  DaemonState,
  ReadyLine,
  endpointReachable,
  pidAlive,
  readDaemonState,
  removeDaemonState,
  writeDaemonState,
} from "./state";

export interface DaemonStatus {
  running: boolean;
  state: DaemonState | undefined;
  /** A state file exists but nothing answers: the daemon died without cleaning up. */
  stale: boolean;
}

export async function daemonStatus(paths: Paths): Promise<DaemonStatus> {
  const state = readDaemonState(paths.daemonState);
  if (!state) return { running: false, state: undefined, stale: false };
  const running = pidAlive(state.pid) && (await endpointReachable(state.runtime));
  return { running, state: running ? state : undefined, stale: !running };
}

export interface Connected {
  state: DaemonState;
  runtime: VaultClient;
  /** Only when asked for: a process that runs agents has no business holding it. */
  console: ConsoleClient | undefined;
  close(): void;
}

export async function connect(paths: Paths, want: { console: boolean }): Promise<Connected> {
  const st = await daemonStatus(paths);
  if (!st.running || !st.state) {
    throw new CliError(
      ExitCode.unavailable,
      "vaultd is not running",
      "Start it with `hades vault start`.",
    );
  }
  const runtime = new VaultClient(st.state.runtime);
  const console_ = want.console ? new ConsoleClient(st.state.console) : undefined;
  return {
    state: st.state,
    runtime,
    console: console_,
    close: () => {
      runtime.close();
      console_?.close();
    },
  };
}

/** This program again, as the daemon. Under tsx or a test the caller sets `ctx.daemon`. */
function daemonCommand(ctx: CliContext): { command: string; args: string[] } {
  if (ctx.daemon) return ctx.daemon;
  const script = process.argv[1];
  if (!script) throw new CliError(ExitCode.failure, "cannot tell which program to start as vaultd");
  return { command: process.execPath, args: [...process.execArgv, script] };
}

export async function startDaemon(
  ctx: CliContext,
  paths: Paths,
  cfg: HadesConfig,
  passphrase: string,
  opts: { tcp: boolean; workspace?: string | undefined },
): Promise<DaemonState> {
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
  const cmd = daemonCommand(ctx);
  const args = [
    ...cmd.args,
    "vault",
    "serve",
    "--dir",
    cfg.vaultDir,
    "--run-dir",
    paths.runDir,
    ...(opts.tcp ? ["--tcp"] : []),
    ...(opts.workspace ? ["--workspace", opts.workspace] : []),
  ];
  // A clean environment: the daemon needs PATH to be found and nothing else.
  const env: Record<string, string> = { NODE_NO_WARNINGS: "1" };
  if (ctx.env.PATH) env.PATH = ctx.env.PATH;
  const child = spawn(cmd.command, args, {
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    cwd: ctx.cwd,
    env,
  });
  child.stdin.on("error", () => undefined);
  child.stdin.end(`${passphrase}\n`);

  const ready = await new Promise<ReadyLine>((resolveReady, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new CliError(ExitCode.unavailable, "vaultd did not start in time"));
    }, 120_000);
    const fail = (e: CliError): void => {
      clearTimeout(timer);
      reject(e);
    };
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString("utf8");
      const nl = out.indexOf("\n");
      if (nl < 0) return;
      clearTimeout(timer);
      try {
        resolveReady(ReadyLine.parse(JSON.parse(out.slice(0, nl))));
      } catch {
        child.kill("SIGKILL");
        fail(new CliError(ExitCode.unavailable, "vaultd sent an unexpected first line"));
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString("utf8");
    });
    child.once("error", () => fail(new CliError(ExitCode.unavailable, "could not start vaultd")));
    child.once("exit", () => {
      // The daemon prints one fixed-text JSON line on failure.
      const line = err.trim().split("\n").pop() ?? "";
      let message = "vaultd exited before it was ready";
      try {
        const m = (JSON.parse(line) as { message?: unknown }).message;
        if (typeof m === "string") message = m.slice(0, 200);
      } catch {
        // keep the generic message
      }
      fail(
        message === "could not unlock the vault"
          ? new CliError(ExitCode.denied, "wrong passphrase, or the keystore is damaged")
          : new CliError(ExitCode.unavailable, message),
      );
    });
  });

  child.stdout.destroy();
  child.stderr.destroy();
  child.unref();
  const state: DaemonState = {
    version: 1,
    pid: child.pid as number,
    startedAt: ctx.now().toISOString(),
    vaultDir: cfg.vaultDir,
    runtime: ready.runtime,
    console: ready.console,
  };
  writeDaemonState(paths.daemonState, state);
  return state;
}

export async function stopDaemon(
  paths: Paths,
  timeoutMs = 20_000,
): Promise<"stopped" | "not-running"> {
  const state = readDaemonState(paths.daemonState);
  if (!state) return "not-running";
  const alive = pidAlive(state.pid) && (await endpointReachable(state.runtime));
  if (!alive) {
    removeDaemonState(paths.daemonState);
    return "not-running";
  }
  process.kill(state.pid, "SIGTERM");
  const until = Date.now() + timeoutMs;
  while (pidAlive(state.pid) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (pidAlive(state.pid)) {
    throw new CliError(ExitCode.failure, "vaultd did not stop in time", `Its pid is ${state.pid}.`);
  }
  removeDaemonState(paths.daemonState);
  return "stopped";
}

/**
 * The daemon itself (`hades vault serve`, started by `vault start`). The passphrase is the first
 * line of stdin; one JSON line goes to stdout when both listeners are up; a signal stops it. The
 * workspace, if any, becomes the user's own grant: one more layer in every token, so the file
 * tools can never reach outside it whatever a role or skill asks for.
 */
export async function serveDaemon(
  ctx: CliContext,
  o: { dir: string; runDir: string; tcp: boolean; workspace?: string | undefined },
): Promise<void> {
  if (ctx.io.interactive) {
    throw new CliError(
      ExitCode.usage,
      "vault serve is started by `hades vault start`; it reads the passphrase from a pipe",
    );
  }
  const passphrase = await ctx.io.readStdinLine();
  if (!passphrase) throw new CliError(ExitCode.denied, "no passphrase on stdin");
  let vault: Vault;
  try {
    vault = await Vault.open({
      dir: resolve(o.dir),
      unlock: { passphrase },
      ...(ctx.testKdf ? { unsafeTestKdf: ctx.testKdf } : {}),
    });
  } catch {
    throw new CliError(ExitCode.denied, "could not unlock the vault");
  }
  const runDir = resolve(o.runDir);
  if (!o.tcp) mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const ceiling: Grant[] | undefined = o.workspace
    ? [
        {
          tool: "*",
          classes: [...ActionClass.options],
          constraints: { roots: [resolve(o.workspace)] },
        },
      ]
    : undefined;
  const daemon = await startVaultd({
    vault,
    runtime: o.tcp ? { kind: "tcp" } : { kind: "unix", path: join(runDir, "runtime.sock") },
    console: o.tcp ? { kind: "tcp" } : { kind: "unix", path: join(runDir, "console.sock") },
    ...(ceiling ? { ceiling } : {}),
    ...(ctx.testKdf ? { unsafeTestKdf: ctx.testKdf } : {}),
  }).catch((e: unknown) => {
    vault.close();
    throw e;
  });
  ctx.io.out(
    `${JSON.stringify({
      event: "ready",
      version: API_VERSION,
      runtime: daemon.endpoints.runtime,
      console: daemon.endpoints.console,
    })}\n`,
  );
  await ctx.stop();
  await daemon.stop().catch(() => undefined);
  vault.close();
}
