import { CLEAN_TAINT, type ToolCall } from "@hades/schemas";
import { describe, expect, it } from "vitest";
import { StepUpError } from "../src/index";
import { grant, makeEnv, stepUp, type Env } from "./helpers";

/**
 * F2 (internal review): taint was keyed by run id alone, so a tainted run that asked for a fresh
 * token under a new run id got a clean one and a card for a reserved action. Taint now also
 * lives on the ticket (the employee, when there is no ticket), and a token for tainted work is
 * tainted whatever was asked. Only a human with a step-up proof lifts it.
 */

const WEB = { tainted: true, sources: ["web:evil.example"] };
const PAY: ToolCall = { id: "c1", tool: "pay.send", args: { to: "acme", amount: "100" } };
const READ: ToolCall = { id: "c0", tool: "fs.read", args: { path: "/a" } };
const GRANTS = [grant("pay.send", ["money"]), grant("fs.read", ["read"])];

function makePayEnv(): Env {
  const env = makeEnv({ approvals: { defaultTtlMs: 60_000 } });
  env.core.catalog.register({ name: "pay.send", actionClass: "money" });
  return env;
}

/** A run that read hostile content: the gateway learns of it from the report, as in production. */
async function taintRun(env: Env, runId: string, employeeId: string, ticketId?: string) {
  const t = await env.issue(GRANTS, { runId, employeeId, ...(ticketId ? { ticketId } : {}) });
  await env.core.gateway.report(READ, t.token, { ok: true, summary: "read a page", taint: WEB });
  return t;
}

describe("taint follows the work, not the run id", () => {
  it("the reviewer's laundering: a fresh run id and a clean request still get a tainted token", async () => {
    const env = makePayEnv();
    await taintRun(env, "run_1", "e1");
    const fresh = await env.issue(GRANTS, { runId: "run_2", employeeId: "e1", taint: CLEAN_TAINT });
    expect(fresh.claims.taint).toEqual(WEB);
    const d = await env.core.gateway.authorize(PAY, fresh.token);
    expect(d).toMatchObject({ status: "deny", reason: expect.stringContaining("tainted") });
    expect(await env.core.approvals.list({ status: "pending" })).toHaveLength(0);
  });

  it("a ticket with tainted history taints every token for it, for any employee", async () => {
    const env = makePayEnv();
    await taintRun(env, "run_1", "e1", "tkt_1");
    const other = await env.issue(GRANTS, { runId: "run_2", employeeId: "e2", ticketId: "tkt_1" });
    expect(other.claims.taint).toEqual(WEB);
    // Other tickets and ticketless work are not touched by it.
    const elsewhere = await env.issue(GRANTS, {
      runId: "run_3",
      employeeId: "e1",
      ticketId: "tkt_2",
    });
    expect(elsewhere.claims.taint.tainted).toBe(false);
    const ticketless = await env.issue(GRANTS, { runId: "run_4", employeeId: "e1" });
    expect(ticketless.claims.taint.tainted).toBe(false);
  });

  it("taint that arrives after a token was issued reaches that token too", async () => {
    const env = makePayEnv();
    const early = await env.issue(GRANTS, { runId: "run_2", employeeId: "e2", ticketId: "tkt_1" });
    expect((await env.core.taint.current(early.claims)).tainted).toBe(false);
    await taintRun(env, "run_1", "e1", "tkt_1");
    expect((await env.core.taint.current(early.claims)).tainted).toBe(true);
    expect(await env.core.gateway.authorize(PAY, early.token)).toMatchObject({ status: "deny" });
  });

  it("only a human with a proof lifts it, one run's entries at a time, and the history stays", async () => {
    const env = makePayEnv();
    await taintRun(env, "run_1", "e1", "tkt_1");
    await taintRun(env, "run_3", "e3", "tkt_1");
    await expect(
      env.core.taint.clear("run_1", "ceo", { method: "passphrase", passphrase: "no" }),
    ).rejects.toThrow(StepUpError);
    const stillDirty = await env.issue(GRANTS, {
      runId: "run_5",
      employeeId: "e5",
      ticketId: "tkt_1",
    });
    expect(stillDirty.claims.taint.tainted).toBe(true);

    await env.core.taint.clear("run_1", "ceo", stepUp);
    // run_3 still counts: the ticket stays tainted.
    expect((await env.core.taint.scopeTaint({ ticketId: "tkt_1" })).sources).toEqual([
      "web:evil.example",
    ]);
    expect(
      (await env.issue(GRANTS, { runId: "run_6", employeeId: "e5", ticketId: "tkt_1" })).claims
        .taint.tainted,
    ).toBe(true);

    await env.core.taint.clear("run_3", "ceo", stepUp);
    const clean = await env.issue(GRANTS, { runId: "run_7", employeeId: "e5", ticketId: "tkt_1" });
    expect(clean.claims.taint.tainted).toBe(false);
    expect(env.audit.byAction("taint.cleared")).toHaveLength(2);
    expect(env.audit.byAction("taint.clear-refused")).toHaveLength(1);
  });

  it("a card shows the taint history, including taint a human cleared earlier", async () => {
    const env = makePayEnv();
    await taintRun(env, "run_1", "e1", "tkt_1");
    await env.core.taint.clear("run_1", "ceo", stepUp);
    const t = await env.issue(GRANTS, { runId: "run_2", employeeId: "e1", ticketId: "tkt_1" });
    const d = await env.core.gateway.authorize(PAY, t.token);
    if (d.status !== "needs-approval") throw new Error(`expected a card, got ${d.status}`);
    const card = await env.core.approvals.get(d.cardId);
    expect(card?.facts["taint.ticket"]).toContain("e1/run_1");
    expect(card?.facts["taint.ticket"]).toContain("web:evil.example");
    expect(card?.facts["taint.ticket"]).toContain("cleared by ceo");
  });

  it("the history survives a restart of the tracker over the same store", async () => {
    const env = makePayEnv();
    await taintRun(env, "run_1", "e1", "tkt_1");
    const again = makeEnv({ store: env.store });
    expect(await again.core.taint.scopeTaint({ ticketId: "tkt_1" })).toEqual(WEB);
  });
});
