import { describe, expect, it } from "vitest";
import {
  createVaultdCore,
  EgressError,
  KillSwitchError,
  StepUpError,
  TokenError,
} from "../src/index";
import { grant, makeEnv, PASS, stepUp } from "./helpers";

const READ = [
  grant("fs.read", ["read"]),
  grant("net.fetch", ["read"], { hosts: ["api.example.com"] }),
];
const fetchReq = {
  method: "GET",
  url: "https://api.example.com/",
  headers: {},
  timeoutMs: 1000,
} as const;

describe("kill switch", () => {
  it("one call ends every entry point: gateway authorize, invoke and report, egress, issuance", async () => {
    const env = makeEnv();
    const tokens = await Promise.all(
      ["run_a", "run_b", "run_c"].map((runId) => env.issue(READ, { runId })),
    );
    for (const { token } of tokens) {
      expect(
        (await env.core.gateway.authorize({ id: "c", tool: "fs.read", args: {} }, token)).status,
      ).toBe("allow");
    }
    await env.core.tokens.killAll("operator pressed the button");

    for (const { token } of tokens) {
      expect(
        await env.core.gateway.authorize({ id: "c", tool: "fs.read", args: {} }, token),
      ).toMatchObject({ status: "deny" });
      expect(
        await env.core.gateway.invoke(
          { id: "c", tool: "net.fetch", args: { method: "GET", url: "https://api.example.com/" } },
          token,
        ),
      ).toMatchObject({ status: "denied" });
      await expect(env.core.egress.fetch(fetchReq, token)).rejects.toThrow(EgressError);
      await expect(env.core.egress.fetch(fetchReq, token)).rejects.toThrow(/kill switch/);
      await env.core.gateway.report({ id: "c", tool: "fs.read", args: {} }, token, {
        ok: true,
        summary: "x",
      });
      await expect(env.core.tokens.verify(token)).rejects.toThrow(KillSwitchError);
    }
    expect(env.transport.requests).toEqual([]);
    expect(
      env.audit
        .byAction("gateway.deny")
        .every((e) => e.data.code === "killed" || e.data.code === undefined),
    ).toBe(true);
    expect(env.audit.byAction("gateway.report")).toHaveLength(0);

    // New tokens are refused while the switch is on, and the refusal is audited.
    await expect(env.issue(READ, { runId: "run_d" })).rejects.toThrow(KillSwitchError);
    expect(env.audit.last("token.refused")?.data).toMatchObject({ reason: "killed" });
  });

  it("calls already waiting on the lock when the switch is thrown are denied", async () => {
    const env = makeEnv();
    const { token } = await env.issue(READ);
    // Fire a burst, kill in the middle, fire another burst: nothing started after the kill may pass.
    const before = Array.from({ length: 5 }, () =>
      env.core.gateway.authorize({ id: "c", tool: "fs.read", args: {} }, token),
    );
    const kill = env.core.tokens.killAll("burst");
    const after = Array.from({ length: 5 }, () =>
      env.core.gateway.authorize({ id: "c", tool: "fs.read", args: {} }, token),
    );
    await Promise.all([...before, kill]);
    const results = await Promise.all(after);
    expect(results.every((r) => r.status === "deny")).toBe(true);
  });

  it("reset needs a step-up proof: refused (and audited) without it, still killed, then works with it", async () => {
    const env = makeEnv();
    const old = await env.issue(READ, { runId: "run_old" });
    await env.core.tokens.killAll("test");
    const ks = env.core.killSwitch;

    for (const bad of [
      undefined,
      {},
      { method: "passphrase", passphrase: "wrong horse" },
      { method: "totp", code: "000000" },
    ]) {
      await expect(ks.reset("alice", bad)).rejects.toThrow(StepUpError);
    }
    expect(env.audit.byAction("kill.reset-refused")).toHaveLength(4);
    expect(env.audit.byAction("kill.reset-refused")[0]!.actor).toBe("alice");
    expect((await ks.state()).killed).toBe(true);
    await expect(env.issue(READ, { runId: "run_new" })).rejects.toThrow(KillSwitchError);

    await ks.reset("alice", { method: "passphrase", passphrase: PASS });
    expect(await ks.state()).toEqual({ epoch: 1, killed: false });
    expect(env.audit.byAction("kill.reset")).toHaveLength(1);
    expect(env.audit.last("kill.reset")).toMatchObject({ actor: "alice", data: { epoch: 1 } });

    // Issuance works again; tokens from before the kill stay dead.
    const fresh = await env.issue(READ, { runId: "run_new" });
    expect(
      (await env.core.gateway.authorize({ id: "c", tool: "fs.read", args: {} }, fresh.token))
        .status,
    ).toBe("allow");
    await expect(env.core.tokens.verify(old.token)).rejects.toThrow(/predates the kill switch/);
    expect(
      (await env.core.gateway.authorize({ id: "c", tool: "fs.read", args: {} }, old.token)).status,
    ).toBe("deny");
  });

  it("both events are audited, with the reason and the epoch", async () => {
    const env = makeEnv();
    await env.core.tokens.killAll("x".repeat(900));
    const kill = env.audit.last("kill.all")!;
    expect(kill).toMatchObject({ actor: "vaultd", data: { epoch: 1 } });
    expect(String(kill.data.reason)).toHaveLength(500); // capped, so a hostile reason cannot bloat the log
    await env.core.killSwitch.reset("alice", stepUp);
    await env.core.tokens.killAll("again");
    expect(env.audit.byAction("kill.all").map((e) => e.data.epoch)).toEqual([1, 2]);
    expect(env.audit.byAction("kill.reset")).toHaveLength(1);
    // Resetting a switch that is not engaged is a no-op for state but still needs the proof.
    await env.core.killSwitch.reset("alice", stepUp);
    await expect(env.core.killSwitch.reset("alice", undefined)).rejects.toThrow(StepUpError);
  });

  it("concurrent kills are serialised: every one gets its own epoch", async () => {
    const env = makeEnv();
    await Promise.all(Array.from({ length: 6 }, (_, i) => env.core.tokens.killAll(`k${i}`)));
    expect(env.audit.byAction("kill.all").map((e) => e.data.epoch)).toEqual([1, 2, 3, 4, 5, 6]);
    expect((await env.core.killSwitch.state()).epoch).toBe(6);
  });

  it("the state is persistent: a new core on the same store is still killed and needs the reset", async () => {
    const env = makeEnv();
    const { token } = await env.issue(READ);
    await env.core.tokens.killAll("restart test");
    const restarted = createVaultdCore({
      store: env.store,
      audit: env.audit,
      clock: env.clock,
      ids: { next: (p) => `${p}_restarted` },
      secrets: env.secrets,
      signingKey: undefined,
      stepUp: { verifyPassphrase: async (_w, p) => p === PASS },
    });
    expect((await restarted.killSwitch.state()).killed).toBe(true);
    await expect(
      restarted.tokens.issue({
        runId: "run_x",
        employeeId: "emp_1",
        layers: [READ],
        taint: { tainted: false, sources: [] },
        ttlSeconds: 60,
      }),
    ).rejects.toThrow(KillSwitchError);
    await restarted.killSwitch.reset("alice", stepUp);
    expect((await restarted.killSwitch.state()).killed).toBe(false);
    await expect(env.core.tokens.verify(token)).rejects.toThrow(TokenError); // Epoch moved on: old tokens stay dead.
  });
});
