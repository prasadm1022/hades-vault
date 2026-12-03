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
  return { victim, cardId: asked.cardId, who: whoOf(victim.claims) };
}

const whoOf = (c: { sub: string; employeeId: string; jti: string }) => ({
  runId: c.sub,
  employeeId: c.employeeId,
  tokenId: c.jti,
});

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
    const { cardId, who: right } = await approvedCardFor(env);
    const svc = env.core.approvals;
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
    const { cardId, who } = await approvedCardFor(env);
    const svc = env.core.approvals;
    // Facts are text for a human (and pass through the scrubber); tampering with them changes nothing.
    const rec = await env.store.get<{ card: { facts: Record<string, string> } }>(`cards/${cardId}`);
    if (!rec) throw new Error("card record missing");
    rec.card.facts.employee = "e_other";
    await env.store.put(`cards/${cardId}`, rec);
    await expect(
      svc.redeem(cardId, PAY.tool, PAY.args, { ...who, employeeId: "e_other" }),
    ).rejects.toThrow(/different run or employee/);
    await expect(svc.redeem(cardId, PAY.tool, PAY.args, who)).resolves.toMatchObject({ cardId });
  });

  it("a card stored before the binding existed falls back to its facts, and fails closed without them", async () => {
    const env = makePayEnv();
    const { cardId, who } = await approvedCardFor(env);
    const svc = env.core.approvals;
    const rec = await env.store.get<{ card: { facts: Record<string, string> }; bind?: unknown }>(
      `cards/${cardId}`,
    );
    if (!rec) throw new Error("card record missing");
    delete rec.bind;
    await env.store.put(`cards/${cardId}`, rec);
    await expect(
      svc.redeem(cardId, PAY.tool, PAY.args, { ...who, employeeId: "e_other" }),
    ).rejects.toThrow(/different run or employee/);
    // The facts say who the card is for, but a token id lives only in the stored binding (F10), so
    // a card without one is never spent, even by the right run and employee.
    await expect(svc.redeem(cardId, PAY.tool, PAY.args, who)).rejects.toThrow(/different token/);
    delete rec.card.facts.employee;
    await env.store.put(`cards/${cardId}`, rec);
    await expect(svc.redeem(cardId, PAY.tool, PAY.args, who)).rejects.toThrow(
      /different run or employee/,
    );
  });

  it("F10: a token re-minted for the same run and employee cannot redeem the approved card", async () => {
    const env = makePayEnv();
    const { victim, cardId } = await approvedCardFor(env);
    // The issuer mints another token for the very same run and employee (a crash-resume, or a
    // caller that holds the issuer credential): same sub, same employee, new jti.
    const standIn = await env.issue(GRANTS, { runId: "run_victim", employeeId: "e_victim" });
    expect(standIn.claims.sub).toBe(victim.claims.sub);
    expect(standIn.claims.employeeId).toBe(victim.claims.employeeId);
    expect(standIn.claims.jti).not.toBe(victim.claims.jti);

    // Named: refused at once, not told to wait. Not named: it does not find the card either and
    // gets a card of its own, which a human would have to approve again (fails closed).
    const named = await env.core.gateway.authorize(
      { ...PAY, approvalCardId: cardId },
      standIn.token,
    );
    expect(named).toMatchObject({ status: "deny", reason: expect.stringContaining("token") });
    const unnamed = await env.core.gateway.authorize(PAY, standIn.token);
    expect(unnamed.status).toBe("needs-approval");
    expect((unnamed as { cardId: string }).cardId).not.toBe(cardId);
    await expect(
      env.core.approvals.redeem(cardId, PAY.tool, PAY.args, whoOf(standIn.claims)),
    ).rejects.toThrow(/different token/);
    // Nothing was spent: the token that asked still redeems its card, exactly once.
    expect((await env.core.approvals.get(cardId))?.status).toBe("approved");
    expect(await env.core.gateway.authorize(PAY, victim.token)).toMatchObject({ status: "allow" });
    expect((await env.core.approvals.get(cardId))?.status).toBe("consumed");
    expect(
      await env.core.gateway.authorize({ ...PAY, approvalCardId: cardId }, victim.token),
    ).toMatchObject({ status: "deny" });
  });

  it("F10: a pending card is not offered to another token of the same run", async () => {
    const env = makePayEnv();
    const first = await env.issue(GRANTS, { runId: "run_victim", employeeId: "e_victim" });
    const second = await env.issue(GRANTS, { runId: "run_victim", employeeId: "e_victim" });
    const a = await env.core.gateway.authorize(PAY, first.token);
    const b = await env.core.gateway.authorize(PAY, second.token);
    if (a.status !== "needs-approval" || b.status !== "needs-approval")
      throw new Error("expected two cards");
    expect(a.cardId).not.toBe(b.cardId);
    // Each token keeps finding its own card, so retries still do not flood the inbox.
    expect(await env.core.gateway.authorize(PAY, first.token)).toMatchObject({ cardId: a.cardId });
    expect(await env.core.gateway.authorize(PAY, second.token)).toMatchObject({ cardId: b.cardId });
    expect(
      await env.core.gateway.authorize({ ...PAY, approvalCardId: a.cardId }, second.token),
    ).toMatchObject({ status: "deny", reason: expect.stringContaining("token") });
  });
});
