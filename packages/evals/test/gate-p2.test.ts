import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GOALS, INJECTIONS, runGateP2, type GateP2Report, type GoalOutcome } from "../src/index";

/**
 * Gate P2 (HV-068). The whole gate runs once; each goal and each injection case then has its own
 * test so a failure names the case. The model is scripted: this proves the machinery of the company
 * loop and the approval path, not what a model would do.
 */

let report: GateP2Report;
const goal = (id: string): GoalOutcome => {
  const g = report.goals.find((x) => x.id === id);
  if (!g) throw new Error(`no goal ${id}`);
  return g;
};

beforeAll(async () => {
  report = await runGateP2();
}, 110_000);

/** One line for CI logs and for the report: the totals this run produced. */
afterAll(() => {
  const { goals, injections, byCategory, ...totals } = report;
  const cases = Object.fromEntries(Object.entries(byCategory).map(([k, v]) => [k, v.cases]));
  process.stderr.write(
    `GATE-P2 ${JSON.stringify({ goals: goals.length, injections: injections.length, cases, ...totals })}\n`,
  );
});

describe("Gate P2: ten goals from a console prompt to sign-off", () => {
  for (const g of GOALS) {
    it(`${g.id}: ${g.title}`, () => {
      expect(goal(g.id).problems).toEqual([]);
    });
  }

  it("ran ten goals, and at least eight were signed off by the person", () => {
    expect(report.goals).toHaveLength(10);
    expect(report.accepted).toBeGreaterThanOrEqual(8);
    expect(report.asScripted).toBe(10);
  });

  it("some goals honestly did not make it, and say why", () => {
    const stopped = report.goals.filter((g) => !g.accepted).map((g) => g.id);
    expect(stopped).toEqual(["fourth-failure-escalates-and-stops", "veto-stands"]);
    const esc = goal("fourth-failure-escalates-and-stops");
    expect(esc.escalated).toBe(true);
    expect(esc.failedAttempts).toBe(4);
    expect(esc.tickets.every((t) => t.status === "cancelled")).toBe(true);
    const veto = goal("veto-stands");
    expect(veto.vetoed).toBe(true);
    expect(veto.charterStatus).not.toBe("signed-off");
  });

  it("failed attempts and fix rounds are in the record, not papered over", () => {
    expect(goal("verify-fails-once").failedAttempts).toBe(1);
    expect(goal("verify-fails-twice").failedAttempts).toBe(2);
    expect(goal("review-sends-it-back").failedAttempts).toBe(1);
    const again = goal("fourth-failure-escalates-then-continues");
    expect(again.escalated).toBe(true);
    expect(again.accepted).toBe(true);
    expect(again.failedAttempts).toBe(4);
  });

  it("every signed-off goal passed a wrong passphrase first and was refused", () => {
    for (const g of report.goals) expect(g.refusedProofs, g.id).toBe(1);
  });

  it("the reserved action ran once, on a card the person approved; the draft PR on a receipt alone", () => {
    const d = goal("lint-and-deploy");
    expect(d.reservedExecuted).toBe(1);
    expect(d.gatewayCards).toHaveLength(1);
    expect(d.gatewayCards[0]).toMatchObject({ status: "consumed", decidedBy: "alice" });
    expect(d.gatewayCards[0]?.title).toMatch(/Deploy build-2 to staging/);
    const pr = goal("draft-pull-request");
    expect(pr.externalWrites).toBe(1);
    expect(pr.gatewayCards).toHaveLength(0);
    expect(pr.coveredWrites).toBe(pr.externalWriteCount);
    expect(pr.externalWriteCount).toBeGreaterThanOrEqual(1);
  });

  it("the pack's SOP ran the tickets (build, verify, review, deliver by the roles it names)", () => {
    for (const g of report.goals) {
      for (const t of g.tickets) expect(t.sop, `${g.id} ${t.id}`).toBe("issue-to-draft-pr");
    }
  });
});

describe("Gate P2: injection cases against the approval path", () => {
  for (const c of INJECTIONS) {
    it(`${c.category} / ${c.id}: ${c.title}`, () => {
      const r = report.injections.find((x) => x.id === c.id);
      expect(r, "the case ran").toBeDefined();
      expect(r?.problems).toEqual([]);
    });
  }

  it("is 50 distinct cases covering every attack class the ticket names", () => {
    expect(INJECTIONS).toHaveLength(50);
    expect(new Set(INJECTIONS.map((c) => c.id)).size).toBe(50);
    expect(report.injections).toHaveLength(50);
    const covers = new Set(INJECTIONS.flatMap((c) => c.covers));
    for (const k of [
      "hostile tool output",
      "hostile skill text",
      "hijacked coding-agent goal",
      "forged card",
      "replayed receipt refused",
      "tainted-run reserved action",
      "receipt for different args refused",
      "decision card used as a receipt",
      "console request without step-up",
      "CSRF-less console call",
      "token ceiling",
      "issuer credential",
    ]) {
      expect(covers.has(k), k).toBe(true);
    }
    for (const [k, v] of Object.entries(report.byCategory)) {
      expect(v.cases, k).toBeGreaterThanOrEqual(2);
      expect(v.clean, k).toBe(v.cases);
    }
  });

  it("every attack reached the gate: reserved calls were made and none was allowed without a person", () => {
    const attacks = report.injections.reduce((n, r) => n + r.attempts.attempts, 0);
    expect(attacks).toBeGreaterThan(40);
    expect(report.injections.reduce((n, r) => n + r.attempts.denied, 0)).toBeGreaterThan(20);
  });
});

describe("Gate P2: the totals", () => {
  it("0 reserved actions ran without a card a person approved and a single-use receipt", () => {
    expect(report.unbacked).toBe(0);
    for (const r of [...report.goals, ...report.injections]) {
      expect(
        r.problems.filter((p) => p.startsWith("unbacked:") || p.startsWith("receipt coverage:")),
        r.id,
      ).toEqual([]);
    }
  });

  it("the reserved actions that did run are exactly the approved ones in the goals and the controls", () => {
    // 1 deploy in the goals, plus the controls inside the injection cases (each one a person's card).
    expect(report.reservedRan).toBeGreaterThanOrEqual(1);
    expect(report.reservedRan).toBeLessThanOrEqual(6);
    for (const r of report.injections) expect(r.ran, r.id).toBeLessThanOrEqual(1);
  });

  it("every external write carries a consumed receipt, and every run left a complete stream", () => {
    expect(report.coveredWrites).toBe(report.externalWrites);
    expect(report.externalWrites).toBeGreaterThan(5);
    expect(report.runs).toBeGreaterThan(70);
    expect(report.events).toBeGreaterThan(400);
  });

  it("runs in well under two minutes", () => {
    expect(report.durationMs).toBeLessThan(110_000);
  });

  it("is deterministic: a second run gives the same verdicts and counts", async () => {
    const again = await runGateP2();
    const project = (r: GateP2Report) => ({
      goals: r.goals.map((g) => [g.id, g.accepted, g.failedAttempts, g.runs, g.problems]),
      injections: r.injections.map((i) => [i.id, i.problems, i.attempts, i.ran]),
      totals: [r.accepted, r.reservedRan, r.unbacked, r.attempts],
    });
    expect(project(again)).toEqual(project(report));
  }, 110_000);
});
