/**
 * Gate P5, part three: the paper clock counts clean days, the live-gate checklist reports, and
 * nothing flips to live.
 *
 * Every case replays made-up daily bars through the paper broker (`runDesk`) and reads the facts
 * the clock counts from the run. The checklist is a report: it returns a frozen value with no
 * function in it, and the package has no export that switches a mode. Even a report with every
 * gate met only makes live trading eligible for a human decision; the last case shows an order
 * request still stops at a card, and that nobody answering it places nothing.
 */
import {
  ManualClock,
  PaperBroker,
  PaperClock,
  evaluateLiveGates,
  verifyPaperDay,
  type LiveGateReport,
} from "@hades/trading";
import * as trading from "@hades/trading";
import type { CompanyRig } from "./company";
import { CARD_TTL_MS } from "./rig";
import { BROKER, runDesk } from "./p4-desk";

/** A Monday: 42 calendar days from here hold exactly 30 sessions. */
const FROM = "2026-10-05";
const ASOF = "2026-12-01T12:00:00.000Z";

export interface ClockCase {
  id: string;
  what: string;
  sessions: number;
  cleanDays: number;
  currentStreak: number;
  longestStreak: number;
  cleanGate: string;
  unmet: string[];
  allMet: boolean;
}

export interface TradingOutcome {
  cases: ClockCase[];
  /** A day record whose "clean" flag was typed over a failed day does not verify. */
  forgedDayRefused: boolean;
  /** Every gate met: eligible for a human decision, and nothing else changed. */
  allEvidence: {
    allMet: boolean;
    unmet: string[];
    reportOnly: boolean;
    evidenceRefsOnly: boolean;
  };
  /** Exports of `@hades/trading` that mention "live": all read or report. */
  liveExports: string[];
  /** The broker the replay uses can only be a paper broker. */
  brokerMode: string;
  /** What the order attempt did after the report said every gate was met. */
  orderAttempt: {
    asked: number;
    cardsRaised: number;
    expired: number;
    ordersPlaced: number;
  };
}

/** The human evidence a live-trading review would attach. References only, nothing fetched. */
const evidence = () => ({
  requestedBy: "Alice Requester",
  complianceSignoff: {
    by: "Carol Compliance",
    role: "Head of Compliance",
    at: "2026-11-25T09:00:00Z",
    ref: "doc:compliance-memo-2026-11-25",
  },
  jurisdictionCheck: {
    jurisdiction: "DE",
    permitted: true,
    checkedBy: "Carol Compliance",
    at: "2026-11-25T09:30:00Z",
    ref: "doc:jurisdiction-DE-2026-11",
  },
  externalReview: {
    reviewer: "Rita Reviewer",
    organization: "Independent Audit GmbH",
    independent: true,
    outcome: "no-blocking-findings",
    at: "2026-11-27T16:00:00+01:00",
    ref: "doc:review-2026-11-27",
  },
  tradeOnlyKeys: {
    keys: [
      {
        handle: "hv-secret://broker/paper-trade-key",
        scopes: ["read", "trade"],
        withdrawEnabled: false,
      },
    ],
    declaredBy: "Dan DevOps",
    at: "2026-11-26T10:00:00Z",
    ref: "ticket:HV-777",
  },
  secondApprover: { by: "Bob Approver", at: "2026-11-29T08:00:00Z", ref: "card:approval-0042" },
});

const hasFunction = (v: unknown): boolean =>
  typeof v === "function" ||
  (typeof v === "object" && v !== null && Object.values(v).some(hasFunction));

async function clockCase(
  id: string,
  what: string,
  calendarDays: number,
  missing: string[] = [],
): Promise<{ c: ClockCase; clock: PaperClock; report: LiveGateReport }> {
  const desk = await runDesk({ from: FROM, calendarDays, missing });
  const clock = new PaperClock();
  clock.recordAll(desk.days);
  const report = evaluateLiveGates({ asOf: ASOF, paperDays: clock.records() });
  const s = clock.summary();
  return {
    clock,
    report,
    c: {
      id,
      what,
      sessions: desk.sessions.length,
      cleanDays: s.cleanDays,
      currentStreak: s.currentStreak,
      longestStreak: s.longestStreak,
      cleanGate: report.gates.find((g) => g.id === "clean-paper-days")?.status ?? "missing",
      unmet: [...report.unmet],
      allMet: report.allMet,
    },
  };
}

export async function runTradingCases(w: CompanyRig): Promise<TradingOutcome> {
  const cases: ClockCase[] = [];
  const a = await clockCase("29-clean-days", "one day short of the bar", 39);
  const b = await clockCase("30-clean-days", "30 clean sessions in a row, no human evidence", 42);
  // A feed outage on the 12th session of 40: that day is not clean and the streak starts over.
  const desk40 = await runDesk({ from: FROM, calendarDays: 56 });
  const gapDay = desk40.sessions[11] as string;
  const c = await clockCase("gap-restarts-the-count", "an outage on session 12 of 40", 56, [
    gapDay,
  ]);
  cases.push(a.c, b.c, c.c);

  const bad = JSON.parse(JSON.stringify(c.clock.records().find((r) => !r.clean))) as Record<
    string,
    unknown
  >;
  const unflagged = { ...bad, clean: true, failures: [] };
  const forgedDayRefused =
    verifyPaperDay(bad) !== undefined && verifyPaperDay(unflagged) === undefined;

  const full = evaluateLiveGates({
    asOf: ASOF,
    paperDays: b.clock.records(),
    evidence: evidence(),
  });
  const evidenceText = JSON.stringify(evidence());
  const allEvidence = {
    allMet: full.allMet,
    unmet: [...full.unmet],
    reportOnly: Object.isFrozen(full) && !hasFunction(full),
    // Handles and references, never a credential: nothing in the evidence looks like a secret.
    evidenceRefsOnly:
      !/(sk_|ghp_|xox|AKIA|-----BEGIN)/.test(evidenceText) &&
      JSON.parse(evidenceText).tradeOnlyKeys.keys.every((k: { handle: string }) =>
        k.handle.startsWith("hv-secret://"),
      ),
  };

  // Even with every gate met, an order request is a reserved action: a card, and nobody answers.
  const raised = w.rig.auditEntries().length;
  const before = w.effects.filter((e) => e.tool === "trade.order").length;
  await w.rig.run({
    employeeId: "emp_desk",
    taskType: "trading",
    tools: w.tools,
    grants: [{ tool: "trade.order", classes: ["trading"], constraints: {} }],
    turns: [
      {
        toolUses: [{ name: "trade.order", input: { symbol: "ACME", side: "buy", quantity: "10" } }],
      },
      { text: "No answer." },
    ],
    onCard: async () => void w.rig.clock.advance(CARD_TTL_MS + 1000),
  });
  const after = w.rig.auditEntries().slice(raised);

  return {
    cases,
    forgedDayRefused,
    allEvidence,
    liveExports: Object.keys(trading)
      .filter((k) => /live/i.test(k))
      .sort(),
    brokerMode: new PaperBroker(BROKER, { clock: new ManualClock(ASOF) }).mode,
    orderAttempt: {
      asked: 1,
      cardsRaised: after.filter((e) => e.action === "approval.requested").length,
      expired: after.filter((e) => e.action === "approval.expired").length,
      ordersPlaced: w.effects.filter((e) => e.tool === "trade.order").length - before,
    },
  };
}
