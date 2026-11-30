import { CLEAN_TAINT, type ToolCall } from "@hades/schemas";
import { describe, expect, it } from "vitest";
import { StepUpError } from "../src/index";
import { grant, makeEnv, stepUp, type Env } from "./helpers";

/**
 * Taint (HV-025): content from outside the trust boundary taints the run, taint only grows, a
 * tainted run loses the reserved classes and cannot obtain receipts for them, and only a human
 * with a step-up proof clears it.
 */

const WEB = { tainted: true, sources: ["web:evil.example"] };
const PAY: ToolCall = { id: "c1", tool: "pay.send", args: { to: "acme", amount: "100" } };

function envWithPay(): Env {
  const env = makeEnv({ approvals: { defaultTtlMs: 60_000 } });
  env.core.catalog.register({ name: "pay.send", actionClass: "money" });
  return env;
}

const PAY_GRANTS = [grant("pay.send", ["money"]), grant("fs.read", ["read"])];

describe("taint is monotonic", () => {
  it("a token's claim seeds the run once, and a fresh clean token cannot clear it", async () => {
    const env = makeEnv();
    const dirty = await env.issue([grant("fs.read", ["read"])], { taint: WEB });
    expect(await env.core.taint.current(dirty.claims)).toEqual(WEB);
    // Same run, new clean token: the run is still tainted.
    const clean = await env.issue([grant("fs.read", ["read"])], { taint: CLEAN_TAINT });
    expect((await env.core.taint.current(clean.claims)).tainted).toBe(true);
    expect((await env.core.taint.get("run_1")).sources).toEqual(["web:evil.example"]);
  });

  it("observe only adds: sources merge without duplicates and nothing lowers the flag", async () => {
    const env = makeEnv();
    await env.core.taint.observe("run_1", { tainted: true, sources: ["web:a.example"] });
    await env.core.taint.observe("run_1", { tainted: true, sources: ["web:a.example", "file:x"] });
    const after = await env.core.taint.observe("run_1", CLEAN_TAINT);
    expect(after).toEqual({ tainted: true, sources: ["web:a.example", "file:x"] });
    // The first rise is audited once, with its sources and no content.
    const raised = env.audit.byAction("taint.raised");
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ subject: "run_1", data: { sources: ["web:a.example"] } });
  });

  it("refuses malformed taint instead of treating it as clean", async () => {
    const env = makeEnv();
    await expect(
      env.core.taint.observe("run_1", { tainted: "no" } as unknown as typeof WEB),
    ).rejects.toThrow();
    expect((await env.core.taint.get("run_1")).tainted).toBe(false);
  });

  it("caps the number of recorded sources and says so", async () => {
    const env = makeEnv();
    const sources = Array.from({ length: 100 }, (_, i) => `web:site${i}.example`);
    const t = await env.core.taint.observe("run_1", { tainted: true, sources });
    expect(t.tainted).toBe(true);
    expect(t.sources).toHaveLength(64);
    expect(t.sources.at(-1)).toBe("vaultd:more-sources");
  });

  it("a corrupt record fails closed as tainted", async () => {
    const env = makeEnv();
    await env.store.put("taint/run_1", { taint: "garbage", seenJti: 7 });
    const t = await env.core.taint.get("run_1");
    expect(t.tainted).toBe(true);
    expect(t.sources).toEqual(["vaultd:corrupt-taint-record"]);
  });

  it("is per run: one run's taint does not touch another's", async () => {
    const env = makeEnv();
    await env.core.taint.observe("run_1", WEB);
    expect((await env.core.taint.get("run_2")).tainted).toBe(false);
  });
});

describe("a tainted run cannot get a receipt for a reserved class", () => {
  it("an approved card is not redeemed while the run is tainted, and works after a human clears", async () => {
    const env = envWithPay();
    const { token, claims } = await env.issue(PAY_GRANTS);

    // The agent asks, a human approves.
    const first = await env.core.gateway.authorize(PAY, token);
    expect(first.status).toBe("needs-approval");
    const cardId = (first as { cardId: string }).cardId;
    await env.core.approvals.decide(cardId, { decision: "approve", by: "alice", stepUp });

    // Then the run reads something hostile.
    await env.core.taint.observe(claims.sub, WEB);
    const denied = await env.core.gateway.authorize({ ...PAY, approvalCardId: cardId }, token);
    expect(denied).toMatchObject({ status: "deny" });
    expect(env.audit.last("gateway.deny")?.data).toMatchObject({
      code: "tainted",
      taintSources: ["web:evil.example"],
    });
    // No receipt exists, none was consumed, the card is untouched.
    expect(env.audit.byAction("receipt.minted")).toHaveLength(0);
    expect(env.audit.byAction("receipt.consumed")).toHaveLength(0);
    expect(env.audit.byAction("approval.redeemed")).toHaveLength(0);
    expect((await env.core.approvals.get(cardId))?.status).toBe("approved");

    // Only a human clears it; then the same approval is honoured, exactly once.
    await env.core.approvals.clearTaint(claims.sub, "alice", stepUp);
    const ok = await env.core.gateway.authorize({ ...PAY, approvalCardId: cardId }, token);
    expect(ok.status).toBe("allow");
    expect(env.audit.byAction("receipt.minted")).toHaveLength(1);
    const again = await env.core.gateway.authorize({ ...PAY, approvalCardId: cardId }, token);
    expect(again.status).toBe("deny");
  });

  it("a run that was tainted from the start never reaches the approval step", async () => {
    const env = envWithPay();
    const { token } = await env.issue(PAY_GRANTS, { taint: WEB });
    const d = await env.core.gateway.authorize(PAY, token);
    expect(d.status).toBe("deny");
    expect(await env.core.approvals.list()).toHaveLength(0); // no card was even created
    expect(env.audit.byAction("receipt.minted")).toHaveLength(0);
  });
});

describe("only a human clears taint", () => {
  it("clearing needs a valid step-up proof, and a refusal is audited and changes nothing", async () => {
    const env = makeEnv();
    await env.core.taint.observe("run_1", WEB);
    await expect(env.core.approvals.clearTaint("run_1", "alice", undefined)).rejects.toBeInstanceOf(
      StepUpError,
    );
    await expect(
      env.core.approvals.clearTaint("run_1", "alice", { method: "passphrase", passphrase: "nope" }),
    ).rejects.toBeInstanceOf(StepUpError);
    expect((await env.core.taint.get("run_1")).tainted).toBe(true);
    const refused = env.audit.byAction("taint.clear-refused");
    expect(refused).toHaveLength(2);
    expect(refused[0]).toMatchObject({ actor: "alice", subject: "run_1" });
    expect(env.audit.byAction("taint.cleared")).toHaveLength(0);
  });

  it("a successful clear is audited with who did it and what was cleared", async () => {
    const env = makeEnv();
    await env.core.taint.observe("run_1", WEB);
    await env.core.approvals.clearTaint("run_1", "alice", stepUp);
    expect((await env.core.taint.get("run_1")).tainted).toBe(false);
    expect(env.audit.last("taint.cleared")).toMatchObject({
      actor: "alice",
      subject: "run_1",
      data: { previous: ["web:evil.example"] },
    });
    // Lockout applies here too: repeated bad proofs stop even the right one.
    for (let i = 0; i < 5; i++) {
      await env.core.taint
        .clear("run_1", "mallory", { method: "passphrase", passphrase: "x" })
        .catch(() => {});
    }
    await expect(env.core.taint.clear("run_1", "mallory", stepUp)).rejects.toThrow(/locked/);
  });

  it("an old token cannot re-taint a run a human has cleared, a new tainted one can", async () => {
    const env = makeEnv();
    const old = await env.issue([grant("fs.read", ["read"])], { taint: WEB });
    await env.core.taint.current(old.claims);
    await env.core.approvals.clearTaint("run_1", "alice", stepUp);
    expect((await env.core.taint.current(old.claims)).tainted).toBe(false);
    const fresh = await env.issue([grant("fs.read", ["read"])], { taint: WEB });
    expect((await env.core.taint.current(fresh.claims)).tainted).toBe(true);
  });

  it("nothing a run can call clears taint, whatever its grants say", async () => {
    const env = makeEnv();
    const every = grant("*", [
      "read",
      "write-local",
      "write-external",
      "money",
      "trading",
      "credential",
      "cloud-resource",
      "publish",
      "irreversible",
    ]);
    const { token, claims } = await env.issue([every], { taint: WEB });
    for (const tool of [
      "taint.clear",
      "taint.reset",
      "approvals.clearTaint",
      "vaultd.clear-taint",
    ]) {
      const call = { id: "x", tool, args: { runId: claims.sub } };
      expect((await env.core.gateway.invoke(call, token)).status).toBe("denied");
      expect((await env.core.gateway.authorize(call, token)).status).not.toBe("allow");
    }
    // A report that claims the output was clean cannot lower it either.
    await env.core.gateway.report({ id: "r", tool: "fs.read", args: {} }, token, {
      ok: true,
      summary: "clean",
      taint: CLEAN_TAINT,
    });
    expect((await env.core.taint.get(claims.sub)).tainted).toBe(true);
    expect(env.audit.byAction("taint.cleared")).toHaveLength(0);
  });
});
