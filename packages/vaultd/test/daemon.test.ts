import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLEAN_TAINT } from "@hades/schemas";
import { unsafeTestKdfParams, Vault } from "@hades/vault";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ConsoleClient,
  keystorePassphraseVerifier,
  runVaultd,
  startVaultd,
  workspaceCeiling,
  VaultClient,
  type Endpoint,
  type RunningVaultd,
} from "../src/index";
import { FakeClock, FakeDns, FakeTransport, grant, reply } from "./helpers";

/**
 * The real assembly (HV-026): a real Vault on disk, the persistent store, its audit log and
 * scrubber, the keystore passphrase as the presence check, and the API on real sockets.
 */

const PASS = "correct horse battery staple";
const VALUE = ["tok", "9f3a7c1d5b2e48a6b0c1"].join("-"); // a secret value stored in the vault
const HANDLE = "hv-secret://github/token";
const kdf = { unsafeTestKdf: unsafeTestKdfParams } as const;
const proof = { method: "passphrase", passphrase: PASS } as const;

let dir: string;
let vault: Vault;
let daemon: RunningVaultd | undefined;
const transport = new FakeTransport();
const dns = new FakeDns({ "api.example.com": [["93.184.216.34"]] });

// The operator's ceiling always pins file roots (F12); these tests use a workspace under `dir`.
const rooted = () => workspaceCeiling([join(dir, "workspace")]);

const start = async (v: Vault, ceiling?: Parameters<typeof startVaultd>[0]["ceiling"]) =>
  startVaultd({
    vault: v,
    runtime: { kind: "unix", path: join(dir, "runtime.sock") },
    console: { kind: "unix", path: join(dir, "console.sock") },
    ceiling: ceiling ?? rooted(),
    clock: new FakeClock(Date.now()),
    core: { egress: { transport, dns } },
    unsafeTestKdf: unsafeTestKdfParams,
  });

const clients = (d: RunningVaultd) => ({
  runtime: new VaultClient(d.endpoints.runtime),
  console: new ConsoleClient(d.endpoints.console!),
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "hv-vaultd-daemon-"));
  const made = await Vault.create({ dir: join(dir, "vault"), passphrase: PASS, ...kdf });
  vault = made.vault;
  await vault.secrets.put("github/token", VALUE, { hosts: ["api.example.com"] });
  transport.requests.length = 0;
  transport.handler = (r) => reply(200, `you sent ${r.headers.authorization ?? "nothing"}`);
});
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  vault.close();
  rmSync(dir, { recursive: true, force: true });
});

const allBytes = (): string =>
  readdirSync(join(dir, "vault"))
    .filter((f) => f.startsWith("vault.sqlite") || f === "keystore.json")
    .map((f) => readFileSync(join(dir, "vault", f)).toString("latin1"))
    .join("\n");

describe("keystore passphrase check", () => {
  it("accepts the vault passphrase and nothing else, without touching the audit log", async () => {
    const verify = keystorePassphraseVerifier(join(dir, "vault"), kdf);
    const before = vault.audit.list().length;
    expect(await verify("alice", PASS)).toBe(true);
    expect(await verify("alice", `${PASS}x`)).toBe(false);
    expect(await verify("alice", "")).toBe(false);
    expect(await verify("alice", "x".repeat(2000))).toBe(false);
    expect(await verify("alice", 42 as unknown as string)).toBe(false);
    expect(vault.audit.list().length).toBe(before);
  });

  it("is false, not a crash, when there is no keystore", async () => {
    const verify = keystorePassphraseVerifier(join(dir, "nowhere"), kdf);
    expect(await verify("alice", PASS)).toBe(false);
  });
});

describe("vaultd on a real vault", () => {
  it("brokers a credentialed fetch: the value reaches the last hop and nowhere else", async () => {
    daemon = await start(vault);
    const { runtime } = clients(daemon);
    const { token } = await runtime.issue({
      runId: "run_1",
      employeeId: "emp_1",
      layers: [[grant("net.fetch", ["read"], { hosts: ["api.example.com"] })]],
      taint: CLEAN_TAINT,
      ttlSeconds: 600,
    });
    const res = await runtime.fetch(
      {
        method: "GET",
        url: "https://api.example.com/me",
        headers: {},
        timeoutMs: 5000,
        auth: { handle: HANDLE, scheme: "bearer" },
      },
      token,
    );
    expect(transport.requests[0]!.headers.authorization).toBe(`Bearer ${VALUE}`);
    // The server echoed the header back; the scrubber turned the value into a marker.
    expect(res.body).not.toContain(VALUE);
    expect(res.body).toContain("Bearer");
    expect(res.taint.tainted).toBe(true);

    // Nothing the runtime holds, and nothing on disk, carries the value or the passphrase.
    expect(JSON.stringify([token, res])).not.toContain(VALUE);
    const bytes = allBytes();
    expect(bytes).not.toContain(VALUE);
    expect(bytes).not.toContain(PASS);
    // Every use of the secret is in the vault's own log, which still verifies.
    expect(vault.audit.list().some((e) => e.action === "secret.resolve")).toBe(true);
    expect(vault.audit.verifyChain().ok).toBe(true);
    runtime.close();
  });

  it("the user's ceiling is one more layer on every token: asking for more gets nothing more", async () => {
    daemon = await start(vault, [grant("fs.read", ["read"], { roots: ["/work"] })]);
    const { runtime } = clients(daemon);
    const { claims } = await runtime.issue({
      runId: "run_1",
      employeeId: "emp_1",
      layers: [[grant("*", ["read", "write-local", "money"])]],
      taint: CLEAN_TAINT,
      ttlSeconds: 600,
    });
    expect(claims.grants).toEqual([
      { tool: "fs.read", classes: ["read"], constraints: { roots: ["/work"] } },
    ]);
    runtime.close();
  });

  it("every approval needs the vault passphrase, even for a card that did not ask for step-up", async () => {
    daemon = await start(vault);
    const { runtime, console: ui } = clients(daemon);
    const card = await runtime.request({
      kind: "charter",
      title: "Hire",
      summary: "Charter",
      facts: {},
      requestedBy: "emp_1",
      requires: { stepUp: false, secondApprover: false },
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await expect(ui.decide(card.id, { decision: "approve", by: "alice" })).rejects.toMatchObject({
      code: "step-up",
    });
    await expect(
      ui.decide(card.id, {
        decision: "approve",
        by: "alice",
        stepUp: { method: "passphrase", passphrase: "not the passphrase" },
      }),
    ).rejects.toMatchObject({ code: "step-up" });
    expect((await runtime.get(card.id))?.status).toBe("pending");
    const done = await ui.decide(card.id, { decision: "approve", by: "alice", stepUp: proof });
    expect(done.status).toBe("approved");
    // The refusals and the approval are in the vault's log, with no passphrase in them.
    const log = JSON.stringify(vault.audit.list({ limit: 1000 }));
    expect(log).toContain("approval.refused");
    expect(log).toContain("approval.approved");
    expect(log).not.toContain(PASS);
    expect(log).not.toContain("not the passphrase");
    runtime.close();
    ui.close();
  });

  it("without a console listener nothing can be approved over a socket", async () => {
    daemon = await startVaultd({
      vault,
      runtime: { kind: "unix", path: join(dir, "only-runtime.sock") },
      ceiling: rooted(),
      clock: new FakeClock(Date.now()),
      unsafeTestKdf: unsafeTestKdfParams,
    });
    expect(daemon.endpoints.console).toBeUndefined();
    expect(readdirSync(dir)).not.toContain("console.sock");
  });

  it("passphrase lockouts span subjects and survive a restart of the daemon", async () => {
    const clock = new FakeClock(Date.now());
    const boot = () =>
      startVaultd({
        vault,
        runtime: { kind: "unix", path: join(dir, "runtime.sock") },
        console: { kind: "unix", path: join(dir, "console.sock") },
        ceiling: rooted(),
        clock,
        core: { egress: { transport, dns }, stepUp: { globalMaxFailures: 3, maxFailures: 50 } },
        unsafeTestKdf: unsafeTestKdfParams,
      });
    daemon = await boot();
    let { console: ui } = clients(daemon);
    // Three wrong guesses, each under a different name: no name reaches its own limit.
    for (const who of ["a", "b"]) {
      await expect(ui.resetKill(who, { method: "passphrase", passphrase: "no" })).rejects.toThrow(
        /invalid/,
      );
    }
    await expect(ui.resetKill("c", { method: "passphrase", passphrase: "no" })).rejects.toThrow(
      /locked/,
    );
    await expect(ui.resetKill("d", proof)).rejects.toThrow(/locked/);
    ui.close();
    await daemon.stop();

    // Restarting vaultd is not a way to reset the lockout.
    daemon = await boot();
    ({ console: ui } = clients(daemon));
    await expect(ui.resetKill("e", proof)).rejects.toThrow(/locked/);
    clock.advance(15 * 60_000 + 1);
    await expect(ui.resetKill("e", proof)).resolves.toBeUndefined();
    ui.close();
  });

  it("a restart keeps cards and the kill switch, and ends every token", async () => {
    daemon = await start(vault);
    let { runtime, console: ui } = clients(daemon);
    const grants = [grant("fs.read", ["read"])];
    const issue = () =>
      runtime.issue({
        runId: "run_1",
        employeeId: "emp_1",
        layers: [grants],
        taint: CLEAN_TAINT,
        ttlSeconds: 600,
      });
    const old = await issue();
    const card = await runtime.request({
      kind: "charter",
      title: "Keep me",
      summary: "Survives a restart",
      facts: {},
      requestedBy: "emp_1",
      requires: { stepUp: false, secondApprover: false },
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await runtime.killAll("before restart");
    runtime.close();
    ui.close();
    await daemon.stop();
    vault.close();

    vault = await Vault.open({ dir: join(dir, "vault"), unlock: { passphrase: PASS }, ...kdf });
    daemon = await start(vault);
    ({ runtime, console: ui } = clients(daemon));
    expect((await runtime.get(card.id))?.title).toBe("Keep me");
    expect(await ui.killState()).toMatchObject({ killed: true, reason: "before restart" });
    await expect(issue()).rejects.toMatchObject({ code: "killed" });
    await ui.resetKill("alice", proof);
    // The old token is dead for two reasons: the epoch moved, and the signing key is new.
    const call = { id: "c", tool: "fs.read", args: { path: join(dir, "workspace", "a") } };
    expect(await runtime.authorize(call, old.token)).toMatchObject({ status: "deny" });
    expect((await runtime.authorize(call, (await issue()).token)).status).toBe("allow");
    expect(vault.audit.verifyChain().ok).toBe(true);
    runtime.close();
    ui.close();
  });
});

describe("runVaultd (the start-up sequence behind main.ts and `hades vault serve`)", () => {
  const runOnce = (over: Partial<Parameters<typeof runVaultd>[0]> = {}) => {
    const stop = new AbortController();
    const lines: string[] = [];
    let ready!: () => void;
    const seen = new Promise<void>((r) => (ready = r));
    const finished = runVaultd({
      dir: join(dir, "vault"),
      runDir: join(dir, "run"),
      ceiling: rooted(),
      passphrase: PASS,
      unsafeTestKdf: unsafeTestKdfParams,
      signal: stop.signal,
      onReady: (l) => {
        lines.push(l);
        ready();
      },
      ...over,
    });
    finished.then(ready, ready); // `seen` settles on a failed start too
    return { stop, lines, seen, finished };
  };

  it("reports one ready line, serves both listeners, and stops and closes on abort", async () => {
    vault.close(); // runVaultd opens the vault itself
    const r = runOnce();
    await r.seen;
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]!.endsWith("\n")).toBe(true);
    const ready = JSON.parse(r.lines[0]!) as { event: string; version: string; runtime: Endpoint };
    expect(ready).toMatchObject({ event: "ready", version: "v1" });
    await expect(new VaultClient(ready.runtime).list()).resolves.toEqual([]);
    r.stop.abort();
    await r.finished;
    await expect(new VaultClient(ready.runtime).list()).rejects.toBeDefined();
    // The vault was closed by runVaultd, so the directory can be opened again right away.
    vault = (await Vault.open({ dir: join(dir, "vault"), unlock: { passphrase: PASS }, ...kdf }))!;
  });

  it("fails with fixed texts: wrong passphrase, and a socket directory it cannot use", async () => {
    vault.close();
    const bad = runOnce({ passphrase: "not the passphrase" });
    await expect(bad.finished).rejects.toMatchObject({
      name: "VaultdStartError",
      reason: "unlock",
      message: "could not unlock the vault",
    });
    expect(bad.lines).toEqual([]);
    // A file where the run directory should be: no sockets, a fixed message, nothing leaked.
    writeFileSync(join(dir, "blocker"), "x");
    const blocked = runOnce({ runDir: join(dir, "blocker", "run") });
    await expect(blocked.finished).rejects.toMatchObject({
      reason: "start",
      message: "could not start",
    });
    vault = (await Vault.open({ dir: join(dir, "vault"), unlock: { passphrase: PASS }, ...kdf }))!;
  });

  it("an already-aborted signal still starts, reports and stops cleanly", async () => {
    vault.close();
    const stop = new AbortController();
    stop.abort();
    const r = runOnce({ signal: stop.signal });
    await r.finished;
    expect(r.lines).toHaveLength(1);
    vault = (await Vault.open({ dir: join(dir, "vault"), unlock: { passphrase: PASS }, ...kdf }))!;
  });
});
