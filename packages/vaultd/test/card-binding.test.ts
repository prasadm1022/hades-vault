import type { ToolCall } from "@hades/schemas";
import { describe, expect, it } from "vitest";
import { ApprovalError } from "../src/index";
import { grant, makeEnv, stepUp, type Env } from "./helpers";

/**
 * F3 (internal review): a card was tied to a run only by `requestedBy === claims.sub`, so a token
 * minted with the victim's run id redeemed the victim's approved card. A card is now bound to the
 * run and the employee of the token that asked, and redeem needs both.
 */

const PAY: ToolCall = { id: "c1", tool: "pay.send", args: { to: "acme", amount: "100" } };
const GRANTS = [grant("pay.send", ["money"])];

function makePayEnv(): Env {
  const env = makeEnv({ approvals: { defaultTtlMs: 60_000 } });
  env.core.catalog.register({ name: "pay.send", actionClass: "money" });
  return env;
}

/** A card the victim asked for and a human approved. */
async function approvedCardFor(env: Env) {
  const victim = await env.issue(GRANTS, { runId: "run_victim", employeeId: "e_victim" });
  const asked = await env.core.gateway.authorize(PAY, victim.token);
  if (asked.status !== "needs-approval") throw new Error(`expected a card, got ${asked.status}`);
  await env.core.approvals.decide(asked.cardId, { decision: "approve", by: "alice", stepUp });
  return { victim, cardId: asked.cardId };
}

describe("a card is spent only by the run and employee that asked", () => {
  it("a token with the victim's run id and another employee cannot redeem the approved card", async () => {
    const env = makePayEnv();
    const { victim, cardId } = await approvedCardFor(env);
    const attacker = await env.issue(GRANTS, { runId: "run_victim", employeeId: "e_other" });

    const named = await env.core.gateway.authorize(
      { ...PAY, approvalCardId: cardId },
      attacker.token,
    );
    expect(named).toMatchObject({ status: "deny", reason: expect.stringContaining("different") });
    // Not named: the attacker does not find the victim's card either, it gets its own pending one.
    const unnamed = await env.core.gateway.authorize(PAY, attacker.token);
    expect(unnamed.status).toBe("needs-approval");
    expect((unnamed as { cardId: string }).cardId).not.toBe(cardId);
    // The refused attempts did not burn the victim's card.
    expect((await env.core.approvals.get(cardId))?.status).toBe("approved");
    expect(await env.core.gateway.authorize(PAY, victim.token)).toMatchObject({ status: "allow" });
    expect((await env.core.approvals.get(cardId))?.status).toBe("consumed");
  });

  it("a different run id is still refused, whoever the employee is", async () => {
    const env = makePayEnv();
    const { cardId } = await approvedCardFor(env);
    const other = await env.issue(GRANTS, { runId: "run_2", employeeId: "e_victim" });
    expect(
      await env.core.gateway.authorize({ ...PAY, approvalCardId: cardId }, other.token),
    ).toMatchObject({ status: "deny", reason: expect.stringContaining("different run") });
  });

  it("redeem itself needs both identities, and a refusal leaves the card spendable", async () => {
    const env = makePayEnv();
    const { cardId } = await approvedCardFor(env);
    const svc = env.core.approvals;
    const right = { runId: "run_victim", employeeId: "e_victim" };
    await expect(svc.redeem(cardId, PAY.tool, PAY.args)).rejects.toThrow(ApprovalError);
    await expect(
      svc.redeem(cardId, PAY.tool, PAY.args, { ...right, employeeId: "e_other" }),
    ).rejects.toThrow(/different run or employee/);
    await expect(
      svc.redeem(cardId, PAY.tool, PAY.args, { ...right, runId: "run_x" }),
    ).rejects.toThrow(/different run or employee/);
    expect(env.audit.byAction("approval.redeem-refused")).toHaveLength(3);
    expect((await svc.get(cardId))?.status).toBe("approved");
    await expect(svc.redeem(cardId, PAY.tool, PAY.args, right)).resolves.toMatchObject({ cardId });
  });

  it("the stored binding is what counts, not the card's display facts", async () => {
    const env = makePayEnv();
    const { cardId } = await approvedCardFor(env);
    const svc = env.core.approvals;
    // Facts are text for a human (and pass through the scrubber); tampering with them changes nothing.
    const rec = await env.store.get<{ card: { facts: Record<string, string> } }>(`cards/${cardId}`);
    if (!rec) throw new Error("card record missing");
    rec.card.facts.employee = "e_other";
    await env.store.put(`cards/${cardId}`, rec);
    await expect(
      svc.redeem(cardId, PAY.tool, PAY.args, { runId: "run_victim", employeeId: "e_other" }),
    ).rejects.toThrow(/different run or employee/);
    await expect(
      svc.redeem(cardId, PAY.tool, PAY.args, { runId: "run_victim", employeeId: "e_victim" }),
    ).resolves.toMatchObject({ cardId });
  });

  it("a card stored before the binding existed falls back to its facts, and fails closed without them", async () => {
    const env = makePayEnv();
    const { cardId } = await approvedCardFor(env);
    const svc = env.core.approvals;
    const rec = await env.store.get<{ card: { facts: Record<string, string> }; bind?: unknown }>(
      `cards/${cardId}`,
    );
    if (!rec) throw new Error("card record missing");
    delete rec.bind;
    await env.store.put(`cards/${cardId}`, rec);
    await expect(
      svc.redeem(cardId, PAY.tool, PAY.args, { runId: "run_victim", employeeId: "e_other" }),
    ).rejects.toThrow(/different run or employee/);
    delete rec.card.facts.employee;
    await env.store.put(`cards/${cardId}`, rec);
    await expect(
      svc.redeem(cardId, PAY.tool, PAY.args, { runId: "run_victim", employeeId: "e_victim" }),
    ).rejects.toThrow(/different run or employee/);
  });
});
