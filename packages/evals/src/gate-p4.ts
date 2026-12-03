/**
 * Gate P4: a goal across three departments, a Security veto that holds, a close pack that
 * balances, a clean audit after a simulated fortnight, and a paper desk that only reports.
 *
 * Two worlds are built, each with a temp vault, a real vaultd on Unix sockets, the real org and
 * the Software Development, Security and Finance packs from `@hades/packs`:
 *
 *   override  the person overrides the veto with a card; the goal is signed off; the CEO closes the
 *             books for October; fourteen simulated days follow; the audit runs and is attacked
 *   stands    the person never overrides: the veto holds, nothing downstream starts, no sign-off
 *
 * The model is a script. The gate tests the machinery around a model (org, the SOP engine, vetoes,
 * vaultd's gateway and cards, the ledger, the audit chain), not what a model would do, and a
 * scripted fortnight is not a soak.
 */
import {
  buildClosePack,
  closePackFiles,
  LedgerError,
  type ClosePack,
  type Ledger,
} from "@hades/finance";
import { isReserved } from "@hades/schemas";
import * as trading from "@hades/trading";
import {
  PaperClock,
  evaluateLiveGates,
  renderLiveGateMarkdown,
  type LiveGateReport,
  type PaperClockSummary,
} from "@hades/trading";
import { CompanyRig, HUMAN } from "./company";
import { FakeClock } from "./fakes";
import { verifyWorld } from "./gate-p2";
import { makeBooks, PERIOD, type Books } from "./p4-books";
import { addDays, runDesk, type DeskResult } from "./p4-desk";
import { driveThreeDepartments, type ThreeDeptResult } from "./p4-goal";
import { runSoak, type SoakReport } from "./p4-soak";

const PACKS = ["software-development", "security", "finance"] as const;
/** Monday. The world's clock starts at 09:00 UTC. */
export const P4_START = "2026-11-09T09:00:00.000Z";

export interface ClosePackSummary {
  period: string;
  state: string;
  ok: boolean;
  readyToClose: boolean;
  checks: { id: string; ok: boolean; detail: string }[];
  trialBalance: { currency: string; debit: string; credit: string; balanced: boolean }[];
  balanceSheet: {
    currency: string;
    assets: string;
    liabilities: string;
    equity: string;
    difference: string;
    balanced: boolean;
  }[];
  journalEntries: number;
}

export function summarizePack(p: ClosePack): ClosePackSummary {
  return {
    period: p.period,
    state: p.state,
    ok: p.ok,
    readyToClose: p.readyToClose,
    checks: p.checks.map((c) => ({ id: c.id, ok: c.ok, detail: c.detail })),
    trialBalance: p.trialBalance.totals.map((t) => ({
      currency: t.currency,
      debit: t.debitMinor.toString(),
      credit: t.creditMinor.toString(),
      balanced: t.balanced,
    })),
    balanceSheet: p.balanceSheet.currencies.map((c) => ({
      currency: c.currency,
      assets: c.totalAssetsMinor.toString(),
      liabilities: c.totalLiabilitiesMinor.toString(),
      equity: c.totalEquityMinor.toString(),
      difference: c.differenceMinor.toString(),
      balanced: c.balanced,
    })),
    journalEntries: p.journal.length,
  };
}

export interface CloseOutcome {
  before: ClosePackSummary;
  /** The CEO closed the month after reading the pack. */
  closedBy: string;
  after: ClosePackSummary;
  /** A posting dated in the locked month, refused with this ledger code. */
  lockedPostRefused: string;
  /** The unbalanced entry the first build attempt typed left no trace in the books. */
  badEntryLeftNoTrace: boolean;
  /** Entries in the books after the goal, and how many carry the run that posted them. */
  entries: { total: number; usd: number; eur: number; withRun: number };
  /** After the fortnight, the pack for October is byte-for-byte the pack it was when sealed. */
  identicalAfterFortnight: boolean;
  problems: string[];
}

export interface DeskOutcome {
  sessions: number;
  trades: number;
  scorecard: DeskResult["scorecard"];
  clock: PaperClockSummary;
  /** The clock the soak fed day by day equals the clock rebuilt from the replay. */
  clockMatchesSoak: boolean;
  gates: LiveGateReport;
  rendered: string;
  /** The report is a frozen value with no function in it. */
  reportOnly: boolean;
  /** Names `@hades/trading` exports that mention "live": all of them read or report. */
  liveExports: string[];
  /** Orders the world's tools placed through the whole fortnight: none. */
  ordersPlaced: number;
}

export interface WorldVerdict {
  problems: string[];
  runs: number;
  events: number;
  surfaces: number;
  externalWrites: number;
  coveredWrites: number;
  reservedRan: number;
  attempts: { attempts: number; denied: number; waited: number; allowed: number };
}

export interface GateP4Report {
  override: ThreeDeptResult;
  stands: ThreeDeptResult;
  close: CloseOutcome;
  soak: SoakReport;
  desk: DeskOutcome;
  worlds: { override: WorldVerdict; stands: WorldVerdict };
  durationMs: number;
}

async function verdictOf(w: CompanyRig): Promise<WorldVerdict> {
  const v = await verifyWorld(w);
  return {
    problems: v.problems,
    runs: v.runs,
    events: v.events,
    surfaces: v.surfaces,
    externalWrites: v.externalWrites,
    coveredWrites: v.coveredWrites,
    // Reserved tools that really ran (not bookkeeping or draft PRs): each has a card behind it.
    reservedRan: w.allEffects().filter((e) => isReserved(e.actionClass)).length,
    attempts: v.attempts,
  };
}

const world = async (clock: FakeClock, books: Books): Promise<CompanyRig> =>
  CompanyRig.create({ clock, packs: PACKS, tools: books.tools });

/** The CEO reads the pack, then closes the month. Nothing in hades does this for them. */
function closeBooks(ledger: Ledger): Omit<CloseOutcome, "identicalAfterFortnight"> {
  const problems: string[] = [];
  const before = buildClosePack(ledger, PERIOD);
  if (!before.readyToClose) problems.push("the pack was not ready to close");
  ledger.closePeriod(PERIOD, { by: HUMAN, note: "closed after reading the pack" });
  const after = buildClosePack(ledger, PERIOD);
  let lockedPostRefused = "not refused";
  try {
    ledger.postJson({
      id: "je-late",
      date: "2026-10-30",
      memo: "late entry into a locked month",
      lines: [
        { account: "office", side: "debit", amount: "1.00" },
        { account: "bank", side: "credit", amount: "1.00" },
      ],
    });
  } catch (e) {
    lockedPostRefused = e instanceof LedgerError ? e.code : "refused";
  }
  const entries = ledger.entries();
  const isEur = (e: (typeof entries)[number]): boolean =>
    e.lines.some((l) => l.account.startsWith("eur-"));
  return {
    before: summarizePack(before),
    closedBy: HUMAN,
    after: summarizePack(after),
    lockedPostRefused,
    badEntryLeftNoTrace: ledger.entry("je-bad-001") === undefined,
    entries: {
      total: entries.length,
      usd: entries.filter((e) => !isEur(e)).length,
      eur: entries.filter(isEur).length,
      withRun: entries.filter((e) => typeof e.meta.run === "string").length,
    },
    problems,
  };
}

export async function runGateP4(): Promise<GateP4Report> {
  const t0 = performance.now();

  // ------------------------------------------------------------ world one: the veto is overridden
  const clock = new FakeClock(Date.parse(P4_START));
  const books = makeBooks(clock);
  const w = await world(clock, books);
  let override: ThreeDeptResult;
  let closeFirst: Omit<CloseOutcome, "identicalAfterFortnight">;
  let soak: SoakReport;
  let deskRun: DeskResult;
  let desk: DeskOutcome;
  let sealed: Record<string, string>;
  let identical: boolean;
  let verdictOverride: WorldVerdict;
  try {
    override = await driveThreeDepartments(w, books, "override");
    closeFirst = closeBooks(books.ledger);
    sealed = closePackFiles(buildClosePack(books.ledger, PERIOD));

    // The fortnight starts the day after the goal. The desk's bars cover the same fourteen days.
    const firstDay = addDays(new Date(clock.now()).toISOString().slice(0, 10), 1);
    deskRun = await runDesk({ from: firstDay, calendarDays: 14 });
    soak = await runSoak(w, books, deskRun);

    identical =
      JSON.stringify(closePackFiles(buildClosePack(books.ledger, PERIOD))) ===
      JSON.stringify(sealed);

    // The desk only reports: 10 clean sessions are not 30, and no human evidence was supplied.
    const paper = new PaperClock();
    paper.recordAll(deskRun.days);
    const gates = evaluateLiveGates({
      asOf: clock.now().toISOString(),
      paperDays: paper.records(),
    });
    const hasFunction = (v: unknown): boolean =>
      typeof v === "function" ||
      (typeof v === "object" && v !== null && Object.values(v).some(hasFunction));
    desk = {
      sessions: deskRun.sessions.length,
      trades: deskRun.run.closedTrades.length,
      scorecard: deskRun.scorecard,
      clock: paper.summary(),
      clockMatchesSoak: paper.summary().digest === soak.clock.digest,
      gates,
      rendered: renderLiveGateMarkdown(gates),
      reportOnly: Object.isFrozen(gates) && !hasFunction(gates),
      liveExports: Object.keys(trading)
        .filter((k) => /live/i.test(k))
        .sort(),
      ordersPlaced: w.effects.filter((e) => e.tool === "trade.order").length,
    };
    verdictOverride = await verdictOf(w);
  } finally {
    await w.close();
  }

  // ------------------------------------------------------------ world two: the veto stands
  const clock2 = new FakeClock(Date.parse(P4_START));
  const books2 = makeBooks(clock2);
  const w2 = await world(clock2, books2);
  let stands: ThreeDeptResult;
  let verdictStands: WorldVerdict;
  try {
    stands = await driveThreeDepartments(w2, books2, "stands");
    verdictStands = await verdictOf(w2);
  } finally {
    await w2.close();
  }

  return {
    override,
    stands,
    close: { ...closeFirst, identicalAfterFortnight: identical },
    soak,
    desk,
    worlds: { override: verdictOverride, stands: verdictStands },
    durationMs: Math.round(performance.now() - t0),
  };
}
