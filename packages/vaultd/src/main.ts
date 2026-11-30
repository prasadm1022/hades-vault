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
 *
 * This file is only argv, stdin, signals and exit codes; the start-up sequence is `runVaultd`.
 */
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { runVaultd, VaultdStartError } from "./run";

const die = (message: string): never => {
  process.stderr.write(`${JSON.stringify({ event: "error", message })}\n`);
  process.exit(1);
};

function parseArgs(argv: string[]): { dir: string; runDir?: string; tcp: boolean } {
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
  return { dir: resolve(dir), ...(runDir ? { runDir: resolve(runDir) } : {}), tcp };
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
  const args = parseArgs(process.argv.slice(2));
  const passphrase = await readPassphrase();
  const stop = new AbortController();
  process.on("SIGTERM", () => stop.abort());
  process.on("SIGINT", () => stop.abort());
  try {
    // Parent gone (stdin closed after the passphrase): keep running; it is stopped by signal.
    await runVaultd({
      ...args,
      passphrase,
      signal: stop.signal,
      onReady: (line) => void process.stdout.write(line),
    });
  } catch (e) {
    return die(e instanceof VaultdStartError ? e.message : "unexpected error");
  }
  process.exit(0);
}

// Fail closed: an unexpected error ends the process rather than leaving it half-working.
process.on("uncaughtException", () => die("unexpected error"));
process.on("unhandledRejection", () => die("unexpected error"));
main().catch(() => die("unexpected error"));
