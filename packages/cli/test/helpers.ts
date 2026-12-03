/** Test seams: a scripted person, a throwaway home, and an in-process vaultd. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unsafeTestKdfParams, Vault } from "@hades/vault";
import {
  ConsoleClient,
  VaultClient,
  startVaultd,
  type Endpoint,
  type RunningVaultd,
} from "@hades/vaultd";
import { runCli, type CliContext, type CliIo } from "../src";
import { pathsFor, type Paths } from "../src/config";
import { operatorCeiling } from "../src/ceiling";
import { demoCatalog } from "../src/demo";
import { writeDaemonState } from "../src/state";

export const PASS = "correct horse battery staple";
export const FIXED_NOW = new Date("2026-11-30T12:00:00.000Z");

export interface FakeIo extends CliIo {
  stdout: string[];
  stderr: string[];
  prompts: string[];
  /** Queue of answers for `readSecret`, in order. */
  secrets: string[];
  /** Lines of stdin for `readStdinLine`. */
  stdin: string[];
  interactive: boolean;
}

export function fakeIo(
  o: { interactive?: boolean; secrets?: string[]; stdin?: string[] } = {},
): FakeIo {
  const io: FakeIo = {
    stdout: [],
    stderr: [],
    prompts: [],
    secrets: [...(o.secrets ?? [])],
    stdin: [...(o.stdin ?? [])],
    interactive: o.interactive ?? false,
    out: (t) => void io.stdout.push(t),
    err: (t) => void io.stderr.push(t),
    async readSecret(prompt) {
      io.prompts.push(prompt);
      if (!io.interactive) throw new Error("test: readSecret without a terminal");
      const next = io.secrets.shift();
      if (next === undefined) throw new Error("test: no scripted secret left");
      return next;
    },
    async readStdinLine() {
      return io.stdin.shift();
    },
  };
  return io;
}

export interface Home {
  home: string;
  paths: Paths;
  cleanup(): void;
}

export function makeHome(): Home {
  const home = mkdtempSync(join(tmpdir(), "hades-cli-test-"));
  return {
    home,
    paths: pathsFor(home),
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

export function ctxFor(home: string, io: CliIo, extra: Partial<CliContext> = {}): CliContext {
  return {
    io,
    env: { HADES_HOME: home, PATH: process.env.PATH },
    cwd: process.cwd(),
    now: () => FIXED_NOW,
    testKdf: unsafeTestKdfParams,
    stop: () => new Promise<void>(() => undefined),
    ...extra,
  };
}

export interface Ran {
  code: number;
  out: string;
  err: string;
  json: () => {
    ok: boolean;
    exit?: number;
    command?: string;
    result?: Record<string, unknown>;
    error?: Record<string, unknown>;
  };
}

/** Runs one command in process with a fresh fake terminal. */
export async function hades(
  home: string,
  argv: string[],
  o: { io?: Partial<Parameters<typeof fakeIo>[0]>; ctx?: Partial<CliContext> } = {},
): Promise<Ran & { io: FakeIo }> {
  const io = fakeIo(o.io);
  const code = await runCli(argv, ctxFor(home, io, o.ctx));
  const out = io.stdout.join("");
  return {
    code,
    out,
    err: io.stderr.join(""),
    io,
    json: () => JSON.parse(out.trim().split("\n").pop() ?? "{}"),
  };
}

/** `hades init` with the test KDF, passphrase from stdin. Returns the recovery key. */
export async function initHome(h: Home, extra: string[] = []): Promise<string> {
  const r = await hades(h.home, ["init", "--passphrase-stdin", "--json", ...extra], {
    io: { stdin: [PASS] },
  });
  if (r.code !== 0) throw new Error(`init failed: ${r.out} ${r.err}`);
  return String(r.json().result?.recoveryKey);
}

export interface Daemon {
  daemon: RunningVaultd;
  vault: Vault;
  console: ConsoleClient;
  runtime: VaultClient;
  stop(): Promise<void>;
}

/**
 * vaultd in this process on the home's vault, with the state file `hades vault start` would have
 * written, so every command finds it the normal way. The demo's catalog knows `deploy.staging`.
 */
export async function startInProcessDaemon(h: Home, vaultDir: string): Promise<Daemon> {
  mkdirSync(h.paths.runDir, { recursive: true, mode: 0o700 });
  const vault = await Vault.open({
    dir: vaultDir,
    unlock: { passphrase: PASS },
    unsafeTestKdf: unsafeTestKdfParams,
  });
  const daemon = await startVaultd({
    vault,
    // The same fixed time the commands run at. Without it vaultd read the wall clock while the CLI
    // used FIXED_NOW, and every card the CLI made (its expiry is FIXED_NOW plus the card's TTL) was
    // "already expired" once the real date passed that moment: 25 tests failed at 12:00 UTC on
    // 2026-12-03 with no code change.
    clock: { now: () => FIXED_NOW },
    runtime: { kind: "unix", path: join(h.paths.runDir, "runtime.sock") },
    console: { kind: "unix", path: join(h.paths.runDir, "console.sock") },
    core: { catalog: demoCatalog() },
    // The user's own grant, rooted as vaultd requires (F12): the file tools get this home and no more.
    // It allows the one reserved class below too: the two layers intersect.
    ceiling: operatorCeiling([h.home], ["cloud-resource"]),
    // The operator's choice, made here as the demo story needs it: tokens may carry the
    // cloud-resource class, so `deploy.staging` can ask a person for a card. Without this vaultd
    // gives no token any reserved class, whatever a role asks for.
    tokenCeiling: { allowReservedClasses: ["cloud-resource"] },
    unsafeTestKdf: unsafeTestKdfParams,
  });
  writeDaemonState(h.paths.daemonState, {
    version: 1,
    pid: process.pid,
    startedAt: FIXED_NOW.toISOString(),
    vaultDir,
    runtime: daemon.endpoints.runtime,
    console: daemon.endpoints.console as Endpoint,
  });
  const runtime = new VaultClient(daemon.endpoints.runtime);
  const consoleApi = new ConsoleClient(daemon.endpoints.console as Endpoint);
  return {
    daemon,
    vault,
    runtime,
    console: consoleApi,
    async stop() {
      runtime.close();
      consoleApi.close();
      await daemon.stop();
      vault.close();
    },
  };
}
