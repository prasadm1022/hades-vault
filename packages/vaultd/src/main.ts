/**
 * vaultd as a process. The process that runs this holds the keys; the agent runtime gets an
 * endpoint and nothing else.
 *
 *   node --import tsx packages/vaultd/src/main.ts --dir <vault dir> [--run-dir <dir>] [--tcp]
 *
 * The vault passphrase is read from the first line of stdin (never from argv or the
 * environment, where it would show up in `ps`). Once the sockets are listening, one JSON line
 * goes to stdout: `{"event":"ready","version":"v1","runtime":<endpoint>,"console":<endpoint>}`.
 * The parent hands the runtime endpoint to the agent process and keeps the console endpoint
 * for the vault console. Over TCP (where Unix sockets are unavailable) that line also carries
 * the two bearer secrets, so stdout must be a pipe to the parent. SIGTERM and SIGINT stop it
 * cleanly. Any startup failure prints one fixed-text JSON line to stderr and exits 1.
 */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Vault } from "@hades/vault";
import { API_VERSION } from "./api/protocol";
import type { ListenSpec } from "./api/server";
import { startVaultd } from "./daemon";

const die = (message: string): never => {
  process.stderr.write(`${JSON.stringify({ event: "error", message })}\n`);
  process.exit(1);
};

function parseArgs(argv: string[]): { dir: string; runDir: string; tcp: boolean } {
  let dir: string | undefined;
  let runDir: string | undefined;
  let tcp = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir") dir = argv[++i];
    else if (a === "--run-dir") runDir = argv[++i];
    else if (a === "--tcp") tcp = true;
    else return die("unknown argument");
  }
  if (!dir) return die("--dir <vault directory> is required");
  return { dir: resolve(dir), runDir: resolve(runDir ?? join(dir, "run")), tcp };
}

async function readPassphrase(): Promise<string> {
  if (process.stdin.isTTY) return die("pipe the passphrase on stdin; vaultd does not prompt");
  const rl = createInterface({ input: process.stdin });
  const line = await new Promise<string | undefined>((res) => {
    rl.once("line", res);
    rl.once("close", () => res(undefined));
  });
  rl.close();
  if (!line) return die("no passphrase on stdin");
  return line as string;
}

async function main(): Promise<void> {
  const { dir, runDir, tcp } = parseArgs(process.argv.slice(2));
  const passphrase = await readPassphrase();
  let vault: Vault;
  try {
    vault = await Vault.open({ dir, unlock: { passphrase } });
  } catch {
    return die("could not unlock the vault");
  }
  const runtime: ListenSpec = tcp
    ? { kind: "tcp" }
    : { kind: "unix", path: join(runDir, "runtime.sock") };
  const consoleSpec: ListenSpec = tcp
    ? { kind: "tcp" }
    : { kind: "unix", path: join(runDir, "console.sock") };
  if (!tcp) mkdirSync(runDir, { recursive: true, mode: 0o700 });
  let daemon;
  try {
    daemon = await startVaultd({ vault, runtime, console: consoleSpec });
  } catch (e) {
    vault.close();
    return die(e instanceof Error && /^vaultd:/.test(e.message) ? e.message : "could not start");
  }
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    daemon
      .stop()
      .catch(() => undefined)
      .finally(() => {
        vault.close();
        process.exit(0);
      });
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  // Parent gone (stdin closed after the passphrase): keep running; it is stopped by signal.
  process.stdout.write(
    `${JSON.stringify({
      event: "ready",
      version: API_VERSION,
      runtime: daemon.endpoints.runtime,
      console: daemon.endpoints.console,
    })}\n`,
  );
}

// Fail closed: an unexpected error ends the process rather than leaving it half-working.
process.on("uncaughtException", () => die("unexpected error"));
process.on("unhandledRejection", () => die("unexpected error"));
main().catch(() => die("unexpected error"));
