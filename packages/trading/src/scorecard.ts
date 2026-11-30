// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors. Written from scratch for this repository.

import { CurrencyCode, Id } from "@hades/schemas";
import { z } from "zod";
import { DecimalError, absBig, divRound, formatMoney, pow10, toUnits } from "./decimal";
import { stableJson } from "./format";
import { FP, fpString, isqrt, meanFp, ratioFp, ratioString, sampleStdevFp } from "./stats";
import type { ClosedTrade, EquityPoint } from "./types";

/**
 * The paper-results scorecard: what a strategy did, after costs, and whether its probabilities
 * were honest. Every number is computed with bigint arithmetic and printed as a decimal string,
 * so the same inputs give the same bytes on any machine. It says nothing about live performance:
 * fills, fees and slippage come from a model.
 */

export const SCORECARD_SCHEMA = "hades.trading.scorecard/1" as const;
/** Below this many closed trades the hit rate and expected value are anecdotes. */
export const MIN_MEANINGFUL_TRADES = 30;
/** Trading days per year used to annualise the daily Sharpe ratio (a convention, not a fact). */
export const ANNUALISATION_DAYS = 252;
const SIGNALS_FOR_CALIBRATION = 100;
const PROB_PLACES = 9;
const PROB_ONE = pow10(PROB_PLACES);

/** A forecast that something happens, scored against what happened. The caller resolves `outcome`. */
export const ProbabilisticSignal = z.strictObject({
  id: Id,
  /** Probability in [0, 1] with at most nine decimals, for example "0.65". */
  probability: z.string().regex(/^(?:0(?:\.\d{1,9})?|1(?:\.0{1,9})?)$/),
  outcome: z.boolean(),
});
export type ProbabilisticSignal = z.input<typeof ProbabilisticSignal>;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface ScorecardOptions {
  /** Number of equal-width calibration bins over [0, 1]. Default 10. */
  readonly calibrationBins?: number;
  /** Cover only this session day and earlier: the scorecard of that day. */
  readonly asOfDay?: string;
  /** How many of the most recent days the Markdown lists. Default 30; JSON always has all. */
  readonly markdownDays?: number;
}

export interface ScorecardInput {
  readonly currency: string;
  /** Decimal places of one major unit of the currency (USD 2). */
  readonly currencyScale: number;
  /** Starting equity in minor units. Must be positive. */
  readonly initialEquity: bigint;
  readonly trades: readonly ClosedTrade[];
  /**
   * Marked equity after each replay step. With it drawdown and Sharpe include open positions.
   * Without it they are built from closed trades only and the card says so.
   */
  readonly equity?: readonly EquityPoint[];
  /** Probabilistic signals to score. Validated: this is model output. */
  readonly signals?: readonly unknown[];
  readonly options?: ScorecardOptions;
}

export interface CalibrationBin {
  /** Lower edge, inclusive. */
  readonly from: string;
  /** Upper edge, exclusive except for the last bin, which includes 1. */
  readonly to: string;
  readonly count: number;
  readonly meanPredicted: string | null;
  readonly observedFrequency: string | null;
  /** observed minus predicted: positive means the signals were too timid. */
  readonly gap: string | null;
}

export interface Calibration {
  readonly signals: number;
  readonly positives: number;
  readonly baseRate: string;
  /** Mean squared error of the probabilities. 0 is perfect; always saying 0.5 scores 0.25. */
  readonly brier: string;
  /** Brier score of always forecasting the base rate: base x (1 - base). */
  readonly referenceBrier: string;
  /** 1 - brier / referenceBrier. Above 0 beats the base rate. Null when the base rate is 0 or 1. */
  readonly brierSkillScore: string | null;
  /** Count-weighted mean of |observed - predicted| over the bins. */
  readonly expectedCalibrationError: string;
  readonly bins: readonly CalibrationBin[];
}

export interface DailyRow {
  readonly day: string;
  readonly closeEquity: string;
  readonly pnl: string;
  readonly return: string;
  readonly tradesClosed: number;
  readonly netPnlClosed: string;
  readonly drawdown: string;
}

export interface Scorecard {
  readonly schema: typeof SCORECARD_SCHEMA;
  readonly notice: string;
  readonly asOf: string | null;
  readonly currency: string;
  readonly currencyScale: number;
  readonly basis: "marked-equity" | "closed-trades";
  readonly initialEquity: string;
  readonly finalEquity: string;
  readonly trades: {
    readonly count: number;
    readonly wins: number;
    readonly losses: number;
    readonly breakeven: number;
  };
  readonly hitRate: string | null;
  /** Mean net P&L per closed trade in minor units, rounded half away from zero. */
  readonly expectedValuePerTrade: string | null;
  readonly averageWin: string | null;
  readonly averageLoss: string | null;
  /** Average win divided by average loss size. */
  readonly payoffRatio: string | null;
  readonly grossProfit: string;
  readonly grossLoss: string;
  /** Gross profit divided by gross loss, both after fees. Null when there is no loss to divide by. */
  readonly profitFactor: string | null;
  readonly costs: {
    readonly netPnl: string;
    readonly fees: string;
    readonly slippageCost: string;
    /** P&L had every fill been at its reference price and free: net + fees + slippage. */
    readonly frictionlessPnl: string;
    readonly netReturn: string;
    readonly frictionlessReturn: string;
    /** (fees + slippage) as a fraction of starting equity. */
    readonly costDrag: string;
  };
  readonly drawdown: {
    readonly maxMinor: string;
    /** Largest fall from a peak as a fraction of that peak. May occur at a different time. */
    readonly maxFraction: string;
    /** When the equity peak before the largest absolute fall was set; null for the starting equity. */
    readonly peakAt: string | null;
    readonly troughAt: string | null;
  };
  readonly sharpe: {
    readonly days: number;
    readonly meanDailyReturn: string | null;
    readonly stdevDailyReturn: string | null;
    /** Mean over sample standard deviation of daily returns, risk-free rate taken as zero. */
    readonly daily: string | null;
    /** daily x sqrt(252). */
    readonly annualised: string | null;
  };
  readonly calibration: Calibration | null;
  readonly daily: readonly DailyRow[];
  readonly warnings: readonly string[];
}

export const SCORECARD_NOTICE =
  "Paper results from a simulated broker. Fills, fees and slippage are modelled, not observed. Gate suites run on scripted data, so they test the machinery and not the quality of any strategy or model. Past paper results do not predict live results.";

// ---------------------------------------------------------------------------------------------
// Pieces

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface Point {
  readonly ts: string;
  readonly day: string;
  readonly equity: bigint;
}

function tradeStats(trades: readonly ClosedTrade[], warnings: string[]) {
  let wins = 0;
  let losses = 0;
  let breakeven = 0;
  let grossProfit = 0n;
  let grossLoss = 0n; // kept positive
  let net = 0n;
  let fees = 0n;
  let slip = 0n;
  let gross = 0n;
  for (const t of trades) {
    net += t.netPnl;
    fees += t.fees;
    slip += t.slippageCost;
    gross += t.grossPnl;
    if (t.netPnl > 0n) {
      wins += 1;
      grossProfit += t.netPnl;
    } else if (t.netPnl < 0n) {
      losses += 1;
      grossLoss += -t.netPnl;
    } else breakeven += 1;
  }
  const n = trades.length;
  if (n === 0) warnings.push("There are no closed trades, so trade statistics are not available.");
  else if (n < MIN_MEANINGFUL_TRADES) {
    warnings.push(
      `Only ${n} closed trades (fewer than ${MIN_MEANINGFUL_TRADES}): hit rate, expected value and profit factor are anecdotes, not evidence.`,
    );
  }
  const avgWin = wins > 0 ? divRound(grossProfit, BigInt(wins), "half-away") : undefined;
  const avgLoss = losses > 0 ? divRound(grossLoss, BigInt(losses), "half-away") : undefined;
  if (n > 0 && losses === 0 && wins > 0) {
    warnings.push("Profit factor is undefined: there is no losing trade.");
  }
  return {
    wins,
    losses,
    breakeven,
    grossProfit,
    grossLoss,
    net,
    fees,
    slip,
    gross,
    hitRate: ratioString(BigInt(wins), BigInt(n), 6),
    ev: n > 0 ? divRound(net, BigInt(n), "half-away") : undefined,
    avgWin,
    avgLoss,
    payoff:
      wins > 0 && losses > 0
        ? ratioString(grossProfit * BigInt(losses), grossLoss * BigInt(wins), 4)
        : null,
    profitFactor: ratioString(grossProfit, grossLoss, 4),
  };
}

function drawdownOf(points: readonly Point[], initial: bigint) {
  let peak = initial;
  let peakTs: string | null = null;
  let maxAbs = 0n;
  let absPeakTs: string | null = null;
  let absTroughTs: string | null = null;
  let relNum = 0n;
  let relDen = 1n;
  for (const p of points) {
    if (p.equity > peak) {
      peak = p.equity;
      peakTs = p.ts;
    }
    const dd = peak - p.equity;
    if (dd > maxAbs) {
      maxAbs = dd;
      absPeakTs = peakTs;
      absTroughTs = p.ts;
    }
    if (peak > 0n && dd * relDen > relNum * peak) {
      relNum = dd;
      relDen = peak;
    }
  }
  return {
    maxMinor: maxAbs.toString(),
    maxFraction: ratioString(relNum, relDen, 6) ?? "0.000000",
    peakAt: absPeakTs,
    troughAt: absTroughTs,
  };
}

function sharpeOf(returnsFp: readonly bigint[], warnings: string[]) {
  const mean = meanFp(returnsFp);
  const sd = sampleStdevFp(returnsFp);
  let daily: bigint | undefined;
  if (returnsFp.length < 2) {
    warnings.push("Sharpe ratio needs at least two daily returns.");
  } else if (sd === undefined || sd === 0n) {
    warnings.push("Sharpe ratio is undefined: daily returns have no variation.");
  } else if (mean !== undefined) {
    daily = ratioFp(mean, sd);
  }
  const root = isqrt(BigInt(ANNUALISATION_DAYS) * FP * FP);
  return {
    days: returnsFp.length,
    meanDailyReturn: mean === undefined ? null : fpString(mean, 6),
    stdevDailyReturn: sd === undefined ? null : fpString(sd, 6),
    daily: daily === undefined ? null : fpString(daily, 4),
    annualised: daily === undefined ? null : fpString(divRound(daily * root, FP, "half-away"), 4),
  };
}

function calibrationOf(raw: readonly unknown[], bins: number): Calibration {
  const sigs = raw.map((s, i) => {
    const r = ProbabilisticSignal.safeParse(s);
    if (!r.success) {
      throw new DecimalError(`signals.${i}: ${r.error.issues[0]?.message ?? "invalid signal"}`);
    }
    return { p: toUnits(r.data.probability, PROB_PLACES), o: r.data.outcome };
  });
  const n = BigInt(sigs.length);
  let positives = 0n;
  let sumSq = 0n; // scale 10^(2 x PROB_PLACES)
  const acc = Array.from({ length: bins }, () => ({ count: 0n, pos: 0n, sumP: 0n }));
  for (const { p, o } of sigs) {
    const target = o ? PROB_ONE : 0n;
    sumSq += (p - target) * (p - target);
    if (o) positives += 1n;
    const idx = Number(p === PROB_ONE ? BigInt(bins - 1) : (p * BigInt(bins)) / PROB_ONE);
    const b = acc[idx];
    if (b) {
      b.count += 1n;
      if (o) b.pos += 1n;
      b.sumP += p;
    }
  }
  const sq = pow10(2 * PROB_PLACES);
  const brier = fpString(divRound(sumSq * FP, n * sq, "half-away"), 6);
  const refNum = positives * (n - positives); // base x (1 - base) = positives x (n - positives) / n^2
  const refBrier = fpString(divRound(refNum * FP, n * n, "half-away"), 6);
  const skill =
    refNum > 0n ? fpString(FP - divRound(sumSq * n * FP, sq * refNum, "half-away"), 6) : null;
  let eceNum = 0n; // sum over bins of |pos x ONE - sumP|, to be divided by n x ONE
  const outBins: CalibrationBin[] = acc.map((b, i) => {
    eceNum += absBig(b.pos * PROB_ONE - b.sumP);
    const meanPredictedFp = b.count > 0n ? ratioFp(b.sumP, b.count * PROB_ONE) : undefined;
    const observedFp = b.count > 0n ? ratioFp(b.pos, b.count) : undefined;
    return {
      from: ratioString(BigInt(i), BigInt(bins), 6) as string,
      to: ratioString(BigInt(i + 1), BigInt(bins), 6) as string,
      count: Number(b.count),
      meanPredicted: meanPredictedFp === undefined ? null : fpString(meanPredictedFp, 6),
      observedFrequency: observedFp === undefined ? null : fpString(observedFp, 6),
      gap:
        meanPredictedFp === undefined || observedFp === undefined
          ? null
          : fpString(observedFp - meanPredictedFp, 6),
    };
  });
  return {
    signals: sigs.length,
    positives: Number(positives),
    baseRate: ratioString(positives, n, 6) as string,
    brier,
    referenceBrier: refBrier,
    brierSkillScore: skill,
    expectedCalibrationError: ratioString(eceNum, n * PROB_ONE, 6) as string,
    bins: outBins,
  };
}

// ---------------------------------------------------------------------------------------------
// The scorecard

export function buildScorecard(input: ScorecardInput): Scorecard {
  const scale = input.currencyScale;
  if (!CurrencyCode.safeParse(input.currency).success) {
    throw new DecimalError("currency must be an upper-case currency code");
  }
  if (!Number.isInteger(scale) || scale < 0 || scale > 18) {
    throw new DecimalError("currencyScale must be an integer from 0 to 18");
  }
  if (typeof input.initialEquity !== "bigint" || input.initialEquity <= 0n) {
    throw new DecimalError("initialEquity must be a positive bigint of minor units");
  }
  const o = input.options ?? {};
  const bins = o.calibrationBins ?? 10;
  if (!Number.isInteger(bins) || bins < 2 || bins > 100) {
    throw new DecimalError("calibrationBins must be an integer from 2 to 100");
  }
  if (o.asOfDay !== undefined && !DAY.test(o.asOfDay)) {
    throw new DecimalError("asOfDay must be YYYY-MM-DD");
  }
  const inScope = (day: string): boolean => o.asOfDay === undefined || day <= o.asOfDay;
  const trades = input.trades
    .filter((t) => inScope(t.day))
    .sort((a, b) => cmpStr(a.closedAt, b.closedAt) || cmpStr(a.id, b.id));
  const initial = input.initialEquity;
  const warnings: string[] = [];
  const stats = tradeStats(trades, warnings);

  // The equity series: marked when the caller has it, otherwise built from closed trades.
  let basis: Scorecard["basis"];
  let points: Point[];
  if (input.equity !== undefined && input.equity.length > 0) {
    basis = "marked-equity";
    points = input.equity
      .filter((p) => inScope(p.day))
      .map((p) => ({ ts: p.ts, day: p.day, equity: p.equity }))
      .sort((a, b) => cmpStr(a.ts, b.ts));
  } else {
    basis = "closed-trades";
    let running = initial;
    points = trades.map((t) => {
      running += t.netPnl;
      return { ts: t.closedAt, day: t.day, equity: running };
    });
    warnings.push(
      "Drawdown and Sharpe are built from closed trades only: open positions are not marked to market.",
    );
  }

  // Close of each day: the last observation of that day.
  const closes = new Map<string, Point>();
  for (const p of points) closes.set(p.day, p);
  const days = [...closes.keys()].sort(cmpStr);

  const returnsFp: bigint[] = [];
  const daily: DailyRow[] = [];
  const tradesByDay = new Map<string, { count: number; net: bigint }>();
  for (const t of trades) {
    const d = tradesByDay.get(t.day) ?? { count: 0, net: 0n };
    d.count += 1;
    d.net += t.netPnl;
    tradesByDay.set(t.day, d);
  }
  let prev = initial;
  let dayPeak = initial;
  let skipped = 0;
  for (const day of days) {
    const close = (closes.get(day) as Point).equity;
    const change = close - prev;
    let ret = "n/a";
    if (prev > 0n) {
      const r = ratioFp(change, prev);
      returnsFp.push(r);
      ret = fpString(r, 6);
    } else skipped += 1;
    if (close > dayPeak) dayPeak = close;
    const t = tradesByDay.get(day);
    daily.push({
      day,
      closeEquity: close.toString(),
      pnl: change.toString(),
      return: ret,
      tradesClosed: t?.count ?? 0,
      netPnlClosed: (t?.net ?? 0n).toString(),
      drawdown: dayPeak > 0n ? (ratioString(dayPeak - close, dayPeak, 6) as string) : "n/a",
    });
    prev = close;
  }
  if (skipped > 0)
    warnings.push(`${skipped} daily returns were skipped: previous equity was not positive.`);

  const finalEquity = points.length > 0 ? (points[points.length - 1] as Point).equity : initial;
  const lastDay = days[days.length - 1];
  const lastTradeDay =
    trades.length > 0 ? (trades[trades.length - 1] as ClosedTrade).day : undefined;
  const asOf =
    o.asOfDay ??
    [lastDay, lastTradeDay]
      .filter((d): d is string => !!d)
      .sort(cmpStr)
      .pop() ??
    null;

  const calibration =
    input.signals !== undefined && input.signals.length > 0
      ? calibrationOf(input.signals, bins)
      : null;
  if (calibration && calibration.signals < SIGNALS_FOR_CALIBRATION) {
    warnings.push(
      `Only ${calibration.signals} signals (fewer than ${SIGNALS_FOR_CALIBRATION}): the calibration bins are too thin to read.`,
    );
  }

  const costTotal = stats.fees + stats.slip;
  return {
    schema: SCORECARD_SCHEMA,
    notice: SCORECARD_NOTICE,
    asOf,
    currency: input.currency,
    currencyScale: scale,
    basis,
    initialEquity: initial.toString(),
    finalEquity: finalEquity.toString(),
    trades: {
      count: trades.length,
      wins: stats.wins,
      losses: stats.losses,
      breakeven: stats.breakeven,
    },
    hitRate: trades.length > 0 ? stats.hitRate : null,
    expectedValuePerTrade: stats.ev === undefined ? null : stats.ev.toString(),
    averageWin: stats.avgWin === undefined ? null : stats.avgWin.toString(),
    averageLoss: stats.avgLoss === undefined ? null : stats.avgLoss.toString(),
    payoffRatio: stats.payoff,
    grossProfit: stats.grossProfit.toString(),
    grossLoss: stats.grossLoss.toString(),
    profitFactor: stats.profitFactor,
    costs: {
      netPnl: stats.net.toString(),
      fees: stats.fees.toString(),
      slippageCost: stats.slip.toString(),
      frictionlessPnl: (stats.net + costTotal).toString(),
      netReturn: ratioString(stats.net, initial, 6) as string,
      frictionlessReturn: ratioString(stats.net + costTotal, initial, 6) as string,
      costDrag: ratioString(costTotal, initial, 6) as string,
    },
    drawdown: drawdownOf(points, initial),
    sharpe: sharpeOf(returnsFp, warnings),
    calibration,
    daily,
    warnings,
  };
}

// ---------------------------------------------------------------------------------------------
// Output

/** Canonical JSON of a scorecard: sorted keys, two-space indent, trailing newline. */
export const renderScorecardJson = (card: Scorecard): string => stableJson(card);

const orNA = (s: string | null): string => s ?? "n/a";

/** A Markdown scorecard with no timestamps: the same card is the same text. */
export function renderScorecardMarkdown(card: Scorecard, options: { days?: number } = {}): string {
  const money = (minor: string | null): string =>
    minor === null ? "n/a" : formatMoney(BigInt(minor), card.currencyScale, card.currency);
  const L: string[] = [];
  L.push("# Paper trading scorecard", "", `> ${card.notice}`, "");
  L.push(`- As of: ${card.asOf ?? "n/a"}`);
  L.push(
    `- Equity basis: ${card.basis === "marked-equity" ? "marked to market" : "closed trades only"}`,
  );
  L.push(`- Starting equity: ${money(card.initialEquity)}`);
  L.push(`- Final equity: ${money(card.finalEquity)}`, "");

  L.push("## Trades", "", "| Metric | Value |", "| --- | ---: |");
  L.push(`| Closed trades | ${card.trades.count} |`);
  L.push(
    `| Wins / losses / breakeven | ${card.trades.wins} / ${card.trades.losses} / ${card.trades.breakeven} |`,
  );
  L.push(`| Hit rate | ${orNA(card.hitRate)} |`);
  L.push(`| Expected value per trade | ${money(card.expectedValuePerTrade)} |`);
  L.push(`| Average win | ${money(card.averageWin)} |`);
  L.push(`| Average loss | ${money(card.averageLoss)} |`);
  L.push(`| Payoff ratio | ${orNA(card.payoffRatio)} |`);
  L.push(`| Gross profit | ${money(card.grossProfit)} |`);
  L.push(`| Gross loss | ${money(card.grossLoss)} |`);
  L.push(`| Profit factor | ${orNA(card.profitFactor)} |`, "");

  L.push("## Return after costs", "", "| Metric | Value |", "| --- | ---: |");
  L.push(`| Frictionless P&L | ${money(card.costs.frictionlessPnl)} |`);
  L.push(`| Fees | ${money(card.costs.fees)} |`);
  L.push(`| Slippage | ${money(card.costs.slippageCost)} |`);
  L.push(`| Net P&L | ${money(card.costs.netPnl)} |`);
  L.push(`| Frictionless return | ${card.costs.frictionlessReturn} |`);
  L.push(`| Cost drag | ${card.costs.costDrag} |`);
  L.push(`| Net return | ${card.costs.netReturn} |`, "");

  L.push("## Risk", "", "| Metric | Value |", "| --- | ---: |");
  L.push(`| Max drawdown | ${money(card.drawdown.maxMinor)} |`);
  L.push(`| Max drawdown, fraction of peak | ${card.drawdown.maxFraction} |`);
  L.push(`| Daily returns used | ${card.sharpe.days} |`);
  L.push(`| Mean daily return | ${orNA(card.sharpe.meanDailyReturn)} |`);
  L.push(`| Stdev of daily returns | ${orNA(card.sharpe.stdevDailyReturn)} |`);
  L.push(`| Sharpe, daily | ${orNA(card.sharpe.daily)} |`);
  L.push(
    `| Sharpe, annualised (x sqrt ${ANNUALISATION_DAYS}) | ${orNA(card.sharpe.annualised)} |`,
    "",
  );

  if (card.calibration) {
    const c = card.calibration;
    L.push("## Calibration", "", "| Metric | Value |", "| --- | ---: |");
    L.push(
      `| Signals | ${c.signals} |`,
      `| Happened | ${c.positives} |`,
      `| Base rate | ${c.baseRate} |`,
    );
    L.push(`| Brier score | ${c.brier} |`, `| Brier of the base rate | ${c.referenceBrier} |`);
    L.push(`| Brier skill score | ${orNA(c.brierSkillScore)} |`);
    L.push(`| Expected calibration error | ${c.expectedCalibrationError} |`, "");
    L.push(
      "| Bin | Count | Mean predicted | Observed | Gap |",
      "| --- | ---: | ---: | ---: | ---: |",
    );
    for (const b of c.bins) {
      L.push(
        `| ${b.from} to ${b.to} | ${b.count} | ${orNA(b.meanPredicted)} | ${orNA(b.observedFrequency)} | ${orNA(b.gap)} |`,
      );
    }
    L.push("");
  }

  const keep = options.days ?? 30;
  const rows = card.daily.slice(Math.max(0, card.daily.length - keep));
  L.push(`## Daily (last ${rows.length} of ${card.daily.length} days)`, "");
  if (rows.length === 0) L.push("No days.", "");
  else {
    L.push("| Day | Close equity | P&L | Return | Trades closed | Net P&L closed | Drawdown |");
    L.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const r of rows) {
      L.push(
        `| ${r.day} | ${money(r.closeEquity)} | ${money(r.pnl)} | ${r.return} | ${r.tradesClosed} | ${money(r.netPnlClosed)} | ${r.drawdown} |`,
      );
    }
    L.push("");
  }

  L.push("## Warnings", "");
  if (card.warnings.length === 0) L.push("None.");
  else for (const w of card.warnings) L.push(`- ${w}`);
  L.push("");
  return L.join("\n");
}
