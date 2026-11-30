/**
 * The real thing: separate `hades` processes, a real vaultd started by `hades vault start` as a
 * detached child, the production key derivation, and a passphrase that only ever travels on a pipe.
 * Slow on purpose (a few seconds of Argon2id per unlock); one test walks the whole path.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { ExitCode, HadesConfig } from "../src";
import { readDaemonState, pidAlive } from "../src/state";
import { PASS, hades, makeHome } from "./helpers";

const here = dirname(fileURLToPath(import.meta.url));
const MAIN = resolve(here, "../src/main.ts");
const ROOT = resolve(here, "../../..");
const h = makeHome();

interface Ran {
  code: number;
  out: string;
  err: string;
}

function cli(args: string[], stdin?: string): Promise<Ran> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", MAIN, "--home", h.home, ...args], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? "", NODE_NO_WARNINGS: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (err += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolveRun({ code: code ?? -1, out, err }));
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin === undefined ? undefined : `${stdin}\n`);
  });
}

const lastJson = (r: Ran) =>
  JSON.parse(r.out.trim().split("\n").pop() ?? "{}") as {
    ok: boolean;
    result?: Record<string, unknown>;
    error?: Record<string, unknown>;
  };

afterAll(async () => {
  const st = readDaemonState(h.paths.daemonState);
  if (st && pidAlive(st.pid)) process.kill(st.pid, "SIGKILL");
  h.cleanup();
});

describe("hades as separate processes", () => {
  it("init, start vaultd, goal, approve, kill, audit and stop, through real sockets", async () => {
    // init with the production key derivation; the recovery key comes out once
    const init = await cli(["init", "--passphrase-stdin", "--json"], PASS);
    expect(init.code, init.err).toBe(0);
    const recovery = String(lastJson(init).result?.recoveryKey);
    expect(recovery).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){8}$/);
    expect(init.out.split(recovery)).toHaveLength(2);
    expect(init.err).toBe("");
    const cfg = HadesConfig.parse(JSON.parse(readFileSync(h.paths.config, "utf8")));
    expect((await cli(["init", "--passphrase-stdin"], PASS)).code).toBe(ExitCode.failure);
    expect((await cli(["vault", "status"])).code).toBe(ExitCode.unavailable);

    // a wrong passphrase starts nothing
    const wrong = await cli(["vault", "start", "--passphrase-stdin"], "not the passphrase");
    expect(wrong.code, wrong.err).toBe(ExitCode.denied);
    expect(wrong.out + wrong.err).not.toContain("not the passphrase");
    expect(existsSync(h.paths.daemonState)).toBe(false);

    // the right one starts a detached daemon that outlives the command
    const start = await cli(["vault", "start", "--passphrase-stdin", "--json"], PASS);
    expect(start.code, start.err).toBe(0);
    const state = readDaemonState(h.paths.daemonState);
    expect(state?.pid).toBeGreaterThan(0);
    expect(state?.pid).not.toBe(process.pid);
    expect(pidAlive(state?.pid as number)).toBe(true);
    expect(start.out + start.err).not.toContain(PASS);
    if (process.platform !== "win32") {
      expect(statSync(join(h.paths.runDir, "runtime.sock")).mode & 0o777).toBe(0o600);
      expect(statSync(join(h.paths.runDir, "console.sock")).mode & 0o777).toBe(0o600);
      expect(statSync(h.paths.daemonState).mode & 0o777).toBe(0o600);
    }
    const status = await cli(["vault", "status", "--json"]);
    expect(status.code).toBe(0);
    expect(status.out).not.toMatch(/secret|bearer/i);
    const again = await cli(["vault", "start", "--passphrase-stdin", "--json"], PASS);
    expect(again.code).toBe(0);
    expect(lastJson(again).result).toMatchObject({ started: false });
    expect(readDaemonState(h.paths.daemonState)?.pid).toBe(state?.pid);

    // a goal from a script is tainted, and a script cannot approve it
    const goal = await cli(["goal", "Fix the lint errors in the sample project", "--json"]);
    expect(goal.code, goal.err).toBe(0);
    const cardId = String(lastJson(goal).result?.cardId);
    expect(lastJson(goal).result).toMatchObject({ tainted: true });
    const inbox = await cli(["inbox", "--json"]);
    expect((lastJson(inbox).result?.cards as unknown[]).length).toBe(1);
    const piped = await cli(["approve", cardId], PASS);
    expect(piped.code).toBe(ExitCode.denied);
    expect(piped.err).toContain("person at a terminal");

    // a person at a terminal (this process stands in for one) approves it with the passphrase
    const ok = await hades(h.home, ["approve", cardId], {
      io: { interactive: true, secrets: [PASS] },
      ctx: { testKdf: undefined },
    });
    expect(ok.code, ok.err).toBe(0);
    const after = await cli(["status", "--json"]);
    expect(lastJson(after).result?.org).toMatchObject({ charters: { active: 1 } });

    // the kill switch: anyone can stop everything, only a person can restart it
    expect((await cli(["kill", "--reason", "e2e"])).code).toBe(0);
    expect((await cli(["status"])).out).toContain("ENGAGED");
    expect((await cli(["kill", "reset"], PASS)).code).toBe(ExitCode.denied);
    const reset = await hades(h.home, ["kill", "reset"], {
      io: { interactive: true, secrets: [PASS] },
      ctx: { testKdf: undefined },
    });
    expect(reset.code, reset.err).toBe(0);

    // the audit log, opened from a second process while the daemon holds the vault
    const audit = await cli(["audit", "verify", "--passphrase-stdin", "--json"], PASS);
    expect(audit.code, audit.err).toBe(0);
    expect(lastJson(audit).result).toMatchObject({ ok: true });
    expect(Number(lastJson(audit).result?.entries)).toBeGreaterThan(10);
    expect(audit.out + audit.err).not.toContain(PASS);

    // stop it: the process is gone, the sockets and the state file with it
    const stop = await cli(["vault", "stop"]);
    expect(stop.code).toBe(0);
    expect(pidAlive(state?.pid as number)).toBe(false);
    expect(existsSync(h.paths.daemonState)).toBe(false);
    expect(existsSync(join(h.paths.runDir, "runtime.sock"))).toBe(false);
    expect((await cli(["vault", "status"])).code).toBe(ExitCode.unavailable);
    expect((await cli(["vault", "stop"])).out).toContain("was not running");
    expect(cfg.vaultDir).toBeTruthy();
  }, 180_000);
});
