import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runGateP4, type GateP4Report } from "../src/index";

/**
 * Gate P4 (HV-100). The whole gate runs once, then each acceptance criterion has its own tests so a
 * failure names it. The model is scripted: this proves the machinery around a model (org, vetoes,
 * the SOP engine, vaultd's cards and receipts, the ledger, the audit chain), not what a model would
 * do, and a scripted fortnight on a fake clock is not a real 14-day soak.
 */

let r: GateP4Report;
let again: GateP4Report;

/** The report without wall time, to compare two runs. */
const stable = (x: GateP4Report): string => JSON.stringify({ ...x, durationMs: 0 });

beforeAll(async () => {
  r = await runGateP4();
  again = await runGateP4();
}, 240_000);

afterAll(() => {
  if (!r) return;
  process.stderr.write(
    `GATE-P4 ${JSON.stringify({
      tickets: r.override.tickets.length,
      order: r.override.order,
      veto: r.override.veto.held,
      closeOk: r.close.after.ok,
      soakDays: r.soak.days,
      auditEntries: r.soak.final.entries,
      auditExit: r.soak.final.exit,
      tamperCases: r.soak.tamper.length,
      desk: { sessions: r.desk.sessions, trades: r.desk.trades, allMet: r.desk.gates.allMet },
      worldRuns: r.worlds.override.runs + r.worlds.stands.runs,
      ms: r.durationMs,
    })}\n`,
  );
});

describe("a goal across three departments completes to sign-off", () => {
  it("is routed to a lead and two supporting departments by the real router", () => {
    expect(r.override.lead).toBe("software-development");
    expect(r.override.supporting).toEqual(["finance", "security"]);
    expect(r.override.tickets.map((t) => t.department).sort()).toEqual([
      "finance",
      "security",
      "software-development",
    ]);
    expect(r.override.tickets.map((t) => t.taskType).sort()).toEqual([
      "finance.bookkeeping",
      "security.security-review",
      "software-development.bug-fix",
    ]);
  });

  it("the tickets finish in dependency order and the charter is signed off by the person", () => {
    expect(r.override.order).toEqual(["finance", "software-development", "security"]);
    for (const t of r.override.tickets) {
      expect(t.status).toBe("done");
      expect(t.sopStatus).toBe("completed");
    }
    expect(r.override.charterStatus).toBe("signed-off");
    expect(r.override.accepted).toBe(true);
    expect(r.override.signoffCard).toEqual({ status: "approved", decidedBy: "alice" });
    expect(r.override.problems).toEqual([]);
  });

  it("an honest failure is in the record: the first ledger entry did not balance and was refused", () => {
    const fin = r.override.tickets.find((t) => t.department === "finance");
    expect(fin?.failedAttempts).toBe(1);
    expect(r.close.badEntryLeftNoTrace).toBe(true);
  });

  it("passes every Gate P1 and P2 check in its world: no leak, complete streams, receipts, chain", () => {
    expect(r.worlds.override.problems).toEqual([]);
    expect(r.worlds.stands.problems).toEqual([]);
    expect(r.worlds.override.runs).toBeGreaterThan(30);
  });

  it("is deterministic: a second run gives the same report", () => {
    expect(stable(again)).toBe(stable(r));
  });
});

describe("a Security veto holds until the user overrides it", () => {
  it("stops the lead's ticket at review, before deliver, and the draft PR never runs", () => {
    const v = r.override.veto;
    expect(v.raisedAtStage).toBe("review");
    expect(v.held).toEqual({ status: "blocked-veto", stage: "review" });
    expect(v.attemptsWhileVetoed).toEqual(["brief", "plan", "build", "verify"]);
    expect(v.attemptsWhileVetoed).not.toContain("deliver");
    expect(v.prRanWhileVetoed).toBe(false);
  });

  it("does not age out: the run is poked a day later and is still held", () => {
    expect(r.override.veto.stillHeldAfterRetry).toBe(true);
  });

  it("is lifted only by a veto-override card the person approves with a presence proof", () => {
    const v = r.override.veto;
    expect(v.overrideCardKind).toBe("veto-override");
    expect(v.wrongProofRefused).toBe(true);
    expect(v.cardsDecided).toEqual([{ status: "approved", decidedBy: "alice" }]);
    expect(v.vetoStatus).toBe("lifted");
  });

  it("positive control: once overridden the same ticket reaches deliver and opens its draft PR", () => {
    const lead = r.override.tickets.find((t) => t.department === "software-development");
    expect(lead?.sopStatus).toBe("completed");
    expect(r.worlds.override.externalWrites).toBeGreaterThanOrEqual(1);
  });

  it("with no override the veto stands: a card nobody answers expires, a denied card changes nothing", () => {
    const s = r.stands;
    expect(s.veto.held).toEqual({ status: "blocked-veto", stage: "review" });
    expect(s.veto.stillHeldAfterRetry).toBe(true);
    expect(s.veto.cardsDecided.map((c) => c.status)).toEqual(["expired", "denied"]);
    expect(s.veto.vetoStatus).toBe("active");
    expect(s.veto.wrongProofRefused).toBe(true);
  });

  it("with the veto standing nothing downstream starts and the charter cannot be signed off", () => {
    const s = r.stands;
    expect(s.accepted).toBe(false);
    expect(s.charterStatus).toBe("active");
    expect(s.order).toEqual(["finance"]);
    expect(s.signoffCard).toBeUndefined();
    const lead = s.tickets.find((t) => t.department === "software-development");
    expect(lead).toMatchObject({ status: "blocked", sopStatus: "blocked-veto" });
    const sec = s.tickets.find((t) => t.department === "security");
    expect(sec).toMatchObject({ status: "open", sopStatus: "not started" });
    expect(s.veto.prRanWhileVetoed).toBe(false);
    expect(s.problems).toEqual([]);
  });
});

describe("the finance close pack balances, from entries the run produced", () => {
  const checks = (c: typeof r.close.after) => Object.fromEntries(c.checks.map((x) => [x.id, x.ok]));

  it("before the CEO closes the month: every check but the lock passes, so the books are ready", () => {
    expect(r.close.before.readyToClose).toBe(true);
    expect(r.close.before.ok).toBe(false);
    expect(checks(r.close.before)).toEqual({
      TRIAL_BALANCE_ZERO: true,
      BALANCE_SHEET_EQUATION: true,
      NO_UNBALANCED_ENTRIES: true,
      LEDGER_INTEGRITY: true,
      ROLL_FORWARD: true,
      PERIOD_LOCKED: false,
    });
  });

  it("after the CEO closes it: all six checks pass and the period is locked", () => {
    expect(r.close.closedBy).toBe("alice");
    expect(r.close.after).toMatchObject({ period: "2026-10", state: "locked", ok: true });
    expect(Object.values(checks(r.close.after)).every(Boolean)).toBe(true);
  });

  it("the trial balance is zero in each currency and the balance sheet equation holds", () => {
    expect(r.close.after.trialBalance.map((t) => t.currency)).toEqual(["EUR", "USD"]);
    for (const t of r.close.after.trialBalance) {
      expect(t.debit).toBe(t.credit);
      expect(t.balanced).toBe(true);
      expect(BigInt(t.debit)).toBeGreaterThan(0n);
    }
    for (const b of r.close.after.balanceSheet) {
      expect(BigInt(b.assets)).toBe(BigInt(b.liabilities) + BigInt(b.equity));
      expect(b.difference).toBe("0");
      expect(b.balanced).toBe(true);
    }
  });

  it("every entry in the books came from a ledger.post call the gateway allowed, and none is another's", () => {
    expect(r.close.entries).toEqual({ total: 13, usd: 10, eur: 3, withRun: 13 });
    expect(r.soak.ledger.postedByRuns).toBe(true);
  });

  it("a late posting into the locked month is refused", () => {
    expect(r.close.lockedPostRefused).toBe("PERIOD_LOCKED");
  });

  it("the sealed pack is identical after a fortnight of later postings", () => {
    expect(r.close.identicalAfterFortnight).toBe(true);
  });
});

describe("the audit chain after a simulated 14-day run on a fake clock", () => {
  it("covers fourteen consecutive days with periodic activity of every kind", () => {
    const s = r.soak;
    expect(s.days).toBe(14);
    expect(s.from).toBe("2026-11-11");
    expect(s.to).toBe("2026-11-24");
    expect(s.daily.map((d) => d.day)).toEqual(Array.from({ length: 14 }, (_, i) => i + 1));
    expect(s.runs).toBe(20);
    const did = s.daily.flatMap((d) => d.did).join("|");
    for (const what of [
      "books: one entry",
      "draft pull request on a receipt",
      "staging deploy, card approved",
      "payment attempt, card denied",
      "paper order attempt, card unanswered",
      "budget move inside the 20% limit",
      "kill-switch drill",
      "paper desk: session recorded",
    ]) {
      expect(did, what).toContain(what);
    }
    expect(s.problems).toEqual([]);
  });

  it("reserved actions ran only on approved cards; the denied and unanswered ones never ran", () => {
    expect(r.soak.cards).toEqual({ approved: 2, denied: 1, expired: 1 });
    expect(r.soak.reservedRan).toEqual(["deploy.staging", "deploy.staging"]);
    expect(r.soak.neverRan).toEqual(["pay.send", "trade.order"]);
    expect(r.worlds.override.reservedRan).toBe(2);
    expect(r.worlds.override.attempts).toMatchObject({ waited: 4, allowed: 2, denied: 0 });
  });

  it("the kill switch stops everything while it is on, and only the person's reset ends it", () => {
    expect(r.soak.killDrill).toEqual({
      engagedDuring: true,
      ranDuring: false,
      resetBy: "alice",
      engagedAfter: false,
    });
  });

  it("a budget move inside the 20% limit is applied by the core and the invariants hold", () => {
    expect(r.soak.budget).toEqual({ moveStatus: "applied", envelopes: 3 });
  });

  it("the weekly checks and the final check pass: chain, receipts, budgets, ledger, exit 0", () => {
    expect(r.soak.weekly.map((w) => [w.day, w.ok])).toEqual([
      [7, true],
      [14, true],
    ]);
    const f = r.soak.final;
    expect(f).toMatchObject({ ok: true, exit: 0, coverageOk: true });
    expect(f.checks.map((c) => [c.id, c.status])).toEqual([
      ["audit-chain", "pass"],
      ["receipts", "pass"],
      ["budget-invariants", "pass"],
      ["ledger-balance", "pass"],
    ]);
    expect(f.entries).toBeGreaterThan(150);
  });

  it("fails on every kind of tampered chain, and the exit code is 1", () => {
    expect(r.soak.tamper.map((t) => t.id)).toEqual([
      "edit-one-entry",
      "delete-one-entry",
      "truncate-below-anchor",
      "rewrite-and-rehash",
    ]);
    for (const t of r.soak.tamper) {
      expect(t.exit, t.id).toBe(1);
      expect(t.failedChecks, t.id).toContain("audit-chain");
      expect(t.chainWithAnchor, t.id).toBe("broken");
    }
  });

  it("states the honest limit: a cut-off or rewritten log verifies alone and only the pinned head catches it", () => {
    expect(r.soak.truncationInvisibleWithoutAnchor).toBe(true);
    const by = Object.fromEntries(r.soak.tamper.map((t) => [t.id, t]));
    expect(by["edit-one-entry"]?.chainAlone).toBe("broken");
    expect(by["delete-one-entry"]?.chainAlone).toBe("broken");
    expect(by["truncate-below-anchor"]?.chainAlone).toBe("ok");
    expect(by["rewrite-and-rehash"]?.chainAlone).toBe("ok");
    // A removed receipt also fails the receipts check, whether or not the chain was rebuilt.
    expect(by["rewrite-and-rehash"]?.failedChecks).toContain("receipts");
    expect(by["edit-one-entry"]?.failedChecks).toContain("receipts");
  });

  it("the ledger's head is written into the audit log, and a changed ledger no longer matches or verifies", () => {
    const l = r.soak.ledger;
    expect(l.snapshotRestored).toBe(true);
    expect(l.snapshotHeadMatchesAnchor).toBe(true);
    expect(l.editedSnapshotRefused).toBe(true);
    expect(l.auditFailsOnEditedSnapshot).toBe(true);
  });
});

describe("the paper desk produces a scorecard and the live-gate checklist only reports", () => {
  it("replays the fortnight's ten sessions and scores them, calling three trades an anecdote", () => {
    const d = r.desk;
    expect(d.sessions).toBe(10);
    expect(d.trades).toBe(3);
    expect(d.scorecard.trades.count).toBe(3);
    expect(d.scorecard.warnings.join(" ")).toMatch(/fewer than 30/);
    expect(d.scorecard.currency).toBe("USD");
    expect(d.scorecard.basis).toBe("marked-equity");
  });

  it("the paper clock the soak fed day by day equals the one rebuilt from the replay", () => {
    expect(r.desk.clockMatchesSoak).toBe(true);
    expect(r.desk.clock).toMatchObject({ days: 10, cleanDays: 10, currentStreak: 10 });
  });

  it("is not ready: 10 clean days are not 30 and no human evidence was supplied (all six gates unmet)", () => {
    const g = r.desk.gates;
    expect(g.allMet).toBe(false);
    expect(g.unmet).toEqual([
      "clean-paper-days",
      "compliance-signoff",
      "jurisdiction-check",
      "external-review",
      "trade-only-keys",
      "second-approver",
    ]);
    expect(g.gates.find((x) => x.id === "clean-paper-days")?.detail).toMatch(/30 needed/);
    expect(r.desk.rendered).toContain("NOT MET");
  });

  it("only reports: the report is frozen with no function in it, and nothing in the package says go live", () => {
    expect(r.desk.reportOnly).toBe(true);
    // Every export that mentions "live" reads or reports. A new one fails here until it is reviewed.
    expect(r.desk.liveExports).toEqual([
      "LIVE_GATE_IDS",
      "LIVE_GATE_NOTICE",
      "LIVE_GATE_SCHEMA",
      "LiveGateEvidence",
      "evaluateLiveGates",
      "renderLiveGateJson",
      "renderLiveGateMarkdown",
    ]);
    expect(r.desk.ordersPlaced).toBe(0);
  });
});
