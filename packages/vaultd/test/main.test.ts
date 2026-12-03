import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLEAN_TAINT } from "@hades/schemas";
import { Vault } from "@hades/vault";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConsoleClient, VaultClient, type Endpoint } from "../src/index";
import { grant } from "./helpers";

/**
 * HV-026: vaultd really is a separate process. The test plays the CLI: it starts the daemon
 * with the passphrase on stdin, gets the endpoints from its first stdout line, and talks to it
 * only through the sockets. This one uses the production key-derivation settings, so it is the
 * slow test in the package (a few seconds).
 */

const ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), "../src/main.ts");
const PASS = "correct horse battery staple";

let dir: string;
let child: ChildProcessWithoutNullStreams | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hv-vaultd-proc-"));
});
afterEach(async () => {
  if (child && child.exitCode === null) {
    child.kill("SIGKILL");
    await new Promise((r) => child!.once("exit", r));
  }
  child = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function launch(args: string[], stdin: string): ChildProcessWithoutNullStreams {
  const c = spawn(process.execPath, ["--import", "tsx", ENTRY, ...args], {
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  c.stdin.end(stdin);
  return c;
}

function firstLine(stream: NodeJS.ReadableStream): Promise<Record<string, unknown>> {
  return new Promise((resolveLine, reject) => {
    let buf = "";
    stream.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        try {
          resolveLine(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
        } catch (e) {
          reject(e as Error);
        }
      }
    });
    stream.on("end", () => reject(new Error("stream ended before a line arrived")));
  });
}

describe("vaultd as a process", () => {
  it("starts from a passphrase on stdin, serves both listeners, and stops on SIGTERM", async () => {
    const vaultDir = join(dir, "vault");
    const made = await Vault.create({ dir: vaultDir, passphrase: PASS });
    made.vault.close();

    child = launch(["--dir", vaultDir, "--workspace", "/work"], `${PASS}\n`);
    const ready = await firstLine(child.stdout);
    expect(ready).toMatchObject({ event: "ready", version: "v1" });
    const runtime = ready.runtime as Endpoint;
    const consoleEp = ready.console as Endpoint;
    expect(runtime.kind).toBe("unix");
    expect(statSync((runtime as { path: string }).path).mode & 0o777).toBe(0o600);
    expect(statSync(join(vaultDir, "run")).mode & 0o777).toBe(0o700);

    // The "runtime process" here is this test: it holds an endpoint and a token string only.
    const client = new VaultClient(runtime);
    const ui = new ConsoleClient(consoleEp);
    const { token } = await client.issue({
      runId: "run_1",
      employeeId: "emp_1",
      layers: [[grant("fs.read", ["read"], { roots: ["/work"] })]],
      taint: CLEAN_TAINT,
      ttlSeconds: 600,
    });
    expect(
      await client.authorize({ id: "c", tool: "fs.read", args: { path: "/work/a" } }, token),
    ).toEqual({ status: "allow", constraints: { roots: ["/work"] } });
    expect((await client.append({ actor: "agent", action: "run.step" })).action).toBe(
      "runtime.run.step",
    );

    // Approvals need the real passphrase, checked by the daemon against its keystore.
    const card = await client.request({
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
    const done = await ui.decide(card.id, {
      decision: "approve",
      by: "alice",
      stepUp: { method: "passphrase", passphrase: PASS },
    });
    expect(done.status).toBe("approved");

    client.close();
    ui.close();
    const exited = new Promise<number | null>((r) => child!.once("exit", (code) => r(code)));
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
    expect(readdirSync(join(vaultDir, "run"))).toEqual([]); // the sockets are gone
  }, 60_000);

  it("refuses a wrong passphrase with a fixed message, and does not leave sockets", async () => {
    const vaultDir = join(dir, "vault");
    (await Vault.create({ dir: vaultDir, passphrase: PASS })).vault.close();
    child = launch(["--dir", vaultDir, "--no-workspace"], "not the passphrase\n");
    const err = await firstLine(child.stderr);
    expect(err).toEqual({ event: "error", message: "could not unlock the vault" });
    expect(await new Promise((r) => child!.once("exit", r))).toBe(1);
    expect(JSON.stringify(err)).not.toContain("not the passphrase");
  }, 60_000);

  it("refuses to run without a passphrase or with bad arguments", async () => {
    child = launch(["--dir", join(dir, "vault"), "--no-workspace"], "");
    expect(await firstLine(child.stderr)).toMatchObject({ event: "error" });
    await new Promise((r) => child!.once("exit", r));
    child = launch(["--nope"], "x\n");
    expect(await firstLine(child.stderr)).toEqual({ event: "error", message: "unknown argument" });
  }, 60_000);

  it("refuses to start without saying where the file tools may go, or both ways at once (F12)", async () => {
    const message =
      "give --workspace <dir> (the folder the file tools may touch) or --no-workspace";
    for (const args of [
      ["--dir", join(dir, "vault")],
      ["--dir", join(dir, "vault"), "--workspace", dir, "--no-workspace"],
    ]) {
      child = launch(args, "x\n");
      expect(await firstLine(child.stderr)).toEqual({ event: "error", message });
      expect(await new Promise((r) => child!.once("exit", r))).toBe(1);
    }
    child = launch(["--dir", join(dir, "vault"), "--workspace"], "x\n");
    expect(await firstLine(child.stderr)).toEqual({
      event: "error",
      message: "--workspace needs a folder",
    });
  }, 60_000);
});
