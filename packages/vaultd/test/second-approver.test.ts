import type { ToolCall } from "@hades/schemas";
import { describe, expect, it } from "vitest";
import { ApprovalError, totp, type PresenceVerifier } from "../src/index";
import { grant, makeEnv, stepUp, type Env } from "./helpers";

/**
 * F4 (internal review): with one shared passphrase a single human approved as `ceo` and again as
 * `ceo2`, so the second-approver control did nothing. A second approval now needs another person
 * and another credential factor (a per-approver TOTP secret or passphrase); with only the shared
 * passphrase configured such a card can never be approved.
 */

const ZAP: ToolCall = { id: "c1", tool: "git", args: { subcommand: "zap" } }; // irreversible
const SECRETS: Record<string, Uint8Array> = {
  alice: new TextEncoder().encode("alice-secret-0123456789"),
  bob: new TextEncoder().encode("bob-secret-9876543210"),
  // Enrolled by mistake with alice's secret: the same factor under another name.
  carol: new TextEncoder().encode("alice-secret-0123456789"),
};

function makeSecondEnv(over: Parameters<typeof makeEnv>[0] = {}): Env {
  return makeEnv({
    approvals: { secondApproverFor: ["irreversible"], defaultTtlMs: 60_000 },
    stepUp: {
      verifyPassphrase: async (_who, p) => p === "correct horse battery staple",
      totpSecret: async (who) => SECRETS[who],
    },
    ...over,
  });
}

const code = (env: Env, who: string) => ({
  method: "totp" as const,
  code: totp(SECRETS[who] as Uint8Array, Math.floor(env.clock.t / 1000)),
});

async function cardFor(env: Env): Promise<string> {
  const run = await env.issue([grant("*", ["irreversible"])]);
  const d = await env.core.gateway.authorize(ZAP, run.token);
  if (d.status !== "needs-approval") throw new Error(`expected a card, got ${d.status}`);
  const card = await env.core.approvals.get(d.cardId);
  expect(card?.requires.secondApprover).toBe(true);
  return d.cardId;
}

describe("second approver needs a second credential", () => {
  it("with only the shared passphrase configured, the card can never reach approved", async () => {
    const env = makeSecondEnv({ stepUp: { verifyPassphrase: async (_w, p) => p === "pw" } });
    const id = await cardFor(env);
    const pw = { method: "passphrase", passphrase: "pw" } as const;
    const first = await env.core.approvals.decide(id, {
      decision: "approve",
      by: "ceo",
      stepUp: pw,
    });
    expect(first.status).toBe("pending");
    // The reviewer's attack: the same human under another name, then under many names.
    for (const name of ["ceo2", "cfo", "board", "ceo3"]) {
      await expect(
        env.core.approvals.decide(id, { decision: "approve", by: name, stepUp: pw }),
      ).rejects.toThrow(ApprovalError);
    }
    expect((await env.core.approvals.get(id))?.status).toBe("pending");
    expect(env.audit.byAction("approval.refused").map((e) => e.data.reason)).toContain(
      "same credential factor",
    );
    // Nobody can redeem it, and it expires to deny.
    env.clock.advance(61_000);
    expect((await env.core.approvals.get(id))?.status).toBe("expired");
  });

  it("two approvers with their own TOTP secrets approve, and the card records both factors", async () => {
    const env = makeSecondEnv();
    const id = await cardFor(env);
    const a = await env.core.approvals.decide(id, {
      decision: "approve",
      by: "alice",
      stepUp: code(env, "alice"),
    });
    expect(a.status).toBe("pending");
    const b = await env.core.approvals.decide(id, {
      decision: "approve",
      by: "bob",
      stepUp: code(env, "bob"),
    });
    expect(b.status).toBe("approved");
    expect(b.decidedBy).toBe("alice,bob");
    const factors = (b.facts["decision.factors"] ?? "").split("; ");
    expect(factors).toHaveLength(2);
    expect(factors[0]).toMatch(/^alice: totp:[0-9a-f]{16}$/);
    expect(factors[1]).toMatch(/^bob: totp:[0-9a-f]{16}$/);
    expect(factors[0]?.split(": ")[1]).not.toBe(factors[1]?.split(": ")[1]);
    expect(env.audit.last("approval.approved")?.data.factors).toHaveLength(2);
  });

  it("one secret under two names is one factor, and one name cannot approve twice", async () => {
    const env = makeSecondEnv();
    const id = await cardFor(env);
    await env.core.approvals.decide(id, {
      decision: "approve",
      by: "alice",
      stepUp: code(env, "alice"),
    });
    env.clock.advance(30_000); // a new TOTP step, so the code is not a replay
    await expect(
      env.core.approvals.decide(id, {
        decision: "approve",
        by: "carol",
        stepUp: code(env, "carol"),
      }),
    ).rejects.toThrow(/different credential/);
    await expect(
      env.core.approvals.decide(id, {
        decision: "approve",
        by: "alice",
        stepUp: code(env, "alice"),
      }),
    ).rejects.toThrow(/already approved/);
    expect((await env.core.approvals.get(id))?.status).toBe("pending");
  });

  it("the shared passphrase can be one of the two factors, but only one", async () => {
    const env = makeSecondEnv();
    const id = await cardFor(env);
    await env.core.approvals.decide(id, { decision: "approve", by: "ceo", stepUp });
    await expect(
      env.core.approvals.decide(id, { decision: "approve", by: "cfo", stepUp }),
    ).rejects.toThrow(/different credential/);
    const done = await env.core.approvals.decide(id, {
      decision: "approve",
      by: "bob",
      stepUp: code(env, "bob"),
    });
    expect(done.status).toBe("approved");
  });

  it("a presence verifier that names no factor cannot complete a two-person card", async () => {
    const anyone: PresenceVerifier = { verify: async () => ({ ok: true }) };
    const env = makeSecondEnv({ presence: anyone });
    const id = await cardFor(env);
    await env.core.approvals.decide(id, { decision: "approve", by: "ceo", stepUp });
    await expect(
      env.core.approvals.decide(id, { decision: "approve", by: "ceo2", stepUp }),
    ).rejects.toThrow(ApprovalError);
    expect((await env.core.approvals.get(id))?.status).toBe("pending");
  });

  it("a card that needs two approvers needs a presence proof from each, whatever it says", async () => {
    const env = makeSecondEnv();
    const card = await env.core.approvals.request({
      kind: "other",
      title: "t",
      summary: "s",
      facts: {},
      requestedBy: "run_x",
      requires: { stepUp: false, secondApprover: true },
      expiresAt: new Date(env.clock.t + 60_000).toISOString(),
    });
    expect(card.requires).toEqual({ stepUp: true, secondApprover: true });
    await expect(
      env.core.approvals.decide(card.id, { decision: "approve", by: "alice" }),
    ).rejects.toThrow();
  });
});
