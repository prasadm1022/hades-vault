// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors. Written from scratch for this repository.

import { z } from "zod";
import {
  PaperBroker,
  type AccountSnapshot,
  type BrokerEvent,
  type PaperBrokerConfig,
} from "./broker";
import { ManualClock } from "./clock";
import { digest } from "./format";
import { LookAheadError, PointInTimeData, type DataQuality, type MarketData } from "./marketdata";
import type { PositionSnapshot, Reconciliation } from "./portfolio";
import {
  canonicalTimestamp,
  utcDay,
  type Bar,
  type ClosedTrade,
  type EquityPoint,
  type Fill,
  type Order,
} from "./types";

/**
 * Replay: feed historical bars through a strategy and a paper broker, one close at a time.
 *
 * Point in time by construction. At each step the replayer
 *   1. sets the clock to the close time of the bars that just arrived,
 *   2. gives the broker those bars (it fills orders that were already resting),
 *   3. shows the strategy a `PointInTimeData` fixed at that time, and
 *   4. sends the strategy's orders to the broker, which can only match them against later bars.
 * The strategy never holds the provider, the timeline or the broker. Whatever it asks for beyond
 * the current time throws LookAheadError, and a violation the strategy swallowed is still
 * recorded by the replayer and fails the run.
 */

export type ReplayErrorCode =
  | "BAD_CONFIG"
  | "INSTRUMENT_MISMATCH"
  | "DATA_GAPS"
  | "NO_DATA"
  | "TOO_LARGE"
  | "LOOK_AHEAD"
  | "BAD_INTENT"
  | "STRATEGY_ERROR"
  | "BROKER_ERROR";

/** A replay that is not valid. There is no partial result: a run that broke a rule is not scored. */
export class ReplayError extends Error {
  override name = "ReplayError";
  readonly code: ReplayErrorCode;
  /** 1-based step at which it failed, or 0 before the first step. */
  readonly step: number;
  readonly at: string | undefined;
  constructor(code: ReplayErrorCode, message: string, step = 0, at?: string) {
    super(message);
    this.code = code;
    this.step = step;
    this.at = at;
  }
}

export interface StrategyContext {
  /** The replay time: the close of the bars that just arrived. */
  readonly now: string;
  /** 1-based step number. */
  readonly step: number;
  /** Prices as they were known at `now`, and nothing later. */
  readonly data: PointInTimeData;
  readonly account: AccountSnapshot;
  position(symbol: string): PositionSnapshot;
  openOrders(symbol?: string): readonly Order[];
}

/**
 * What a strategy asks for. An `order` is an order request exactly as the broker takes it (the
 * broker validates it and the risk gate decides); `cancel` names an order id.
 */
export type Intent = { readonly order: Record<string, unknown> } | { readonly cancel: string };

/**
 * Anything that can turn what it knows at a close into intents: a rule, a script, a model behind
 * a sidecar. It may be asynchronous. Its output is untrusted and validated before use.
 */
export interface Strategy {
  readonly id: string;
  onBars(ctx: StrategyContext): readonly Intent[] | Promise<readonly Intent[]>;
}

const MAX_INTENTS_PER_STEP = 100;
const IntentsSchema = z
  .array(
    z.union([
      z.strictObject({ order: z.record(z.string(), z.unknown()) }),
      z.strictObject({ cancel: z.string().min(1).max(128) }),
    ]),
  )
  .max(MAX_INTENTS_PER_STEP);

export interface DecisionRecord {
  readonly step: number;
  readonly at: string;
  readonly kind: "order" | "cancel";
  readonly idempotencyKey?: string;
  readonly result: "accepted" | "duplicate" | "rejected" | "cancelled" | "not-open" | "unknown";
  readonly orderId?: string;
  /** Rejection codes from the broker and the risk gate. */
  readonly reasons?: readonly string[];
}

export interface ReplayConfig {
  /** The paper broker to run against. This module builds it; nothing live can be passed in. */
  readonly broker: PaperBrokerConfig;
  readonly data: MarketData;
  readonly strategy: Strategy;
  /** Run over data with gaps. Default false: a gap is a bar the broker and strategy never saw. */
  readonly allowDataGaps?: boolean;
  /** Only steps whose close time is at or after `from` and at or before `to`. */
  readonly from?: string;
  readonly to?: string;
  /** Refuse to run more steps than this. Default 5,000,000. */
  readonly maxSteps?: number;
}

export interface ReplayResult {
  readonly strategyId: string;
  readonly steps: number;
  /** Close time of the first and last step. */
  readonly from: string;
  readonly to: string;
  readonly initialEquity: bigint;
  readonly account: AccountSnapshot;
  readonly fills: readonly Fill[];
  /** Closed trades, each with `settledAt`: the time its outcome counts as final. */
  readonly closedTrades: readonly ClosedTrade[];
  /** Marked equity after each step. */
  readonly equity: readonly EquityPoint[];
  readonly events: readonly BrokerEvent[];
  readonly decisions: readonly DecisionRecord[];
  readonly reconciliation: Reconciliation;
  readonly gateBypasses: number;
  readonly dataQuality: readonly DataQuality[];
  /** Hash of the whole books and decisions: two identical replays have the same digest. */
  readonly digest: string;
}

const DEFAULT_MAX_STEPS = 5_000_000;

const message = (e: unknown): string =>
  (e instanceof Error ? e.message : "unknown error").slice(0, 300);

export async function replay(config: ReplayConfig): Promise<ReplayResult> {
  const { data, strategy } = config;
  const maxSteps = config.maxSteps ?? DEFAULT_MAX_STEPS;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new ReplayError("BAD_CONFIG", "maxSteps must be a positive integer");
  }
  if (
    typeof strategy?.id !== "string" ||
    strategy.id.length === 0 ||
    typeof strategy.onBars !== "function"
  ) {
    throw new ReplayError("BAD_CONFIG", "a strategy needs an id and an onBars function");
  }
  const from = config.from === undefined ? undefined : canonicalTimestamp(config.from, "from");
  const to = config.to === undefined ? undefined : canonicalTimestamp(config.to, "to");

  // The clock starts at the first close; the broker only ever sees the replay's time.
  const symbols = data.symbols();
  const closeSets = symbols.map((s) => data.closeTimes(s));
  const timeline = [...new Set(closeSets.flat())]
    .filter((t) => (from === undefined || t >= from) && (to === undefined || t <= to))
    .sort();
  const first = timeline[0];
  const lastT = timeline[timeline.length - 1];
  if (first === undefined || lastT === undefined) {
    throw new ReplayError("NO_DATA", "there are no bars in the replay window");
  }
  if (timeline.length > maxSteps) {
    throw new ReplayError("TOO_LARGE", `${timeline.length} steps exceed the limit of ${maxSteps}`);
  }

  const clock = new ManualClock(first);
  let broker: PaperBroker;
  try {
    broker = new PaperBroker(config.broker, { clock });
  } catch (e) {
    throw new ReplayError("BAD_CONFIG", `broker config: ${message(e)}`);
  }

  // The data and the broker must mean the same thing by every symbol.
  for (const s of symbols) {
    const mine = broker.instruments.get(s);
    const theirs = data.instrument(s);
    if (!mine)
      throw new ReplayError("INSTRUMENT_MISMATCH", `data has ${s} but the broker does not`);
    if (
      mine.priceScale !== theirs.priceScale ||
      mine.qtyScale !== theirs.qtyScale ||
      mine.tickUnits !== theirs.tickUnits ||
      mine.lotUnits !== theirs.lotUnits ||
      mine.currency !== theirs.currency
    ) {
      throw new ReplayError(
        "INSTRUMENT_MISMATCH",
        `${s} is specified differently in the data and the broker`,
      );
    }
  }
  const quality = symbols.map((s) => data.quality(s));
  const gappy = quality.filter((q) => !q.ok);
  if (gappy.length > 0 && config.allowDataGaps !== true) {
    throw new ReplayError(
      "DATA_GAPS",
      `the data has gaps (${gappy.map((q) => `${q.symbol}: ${q.missingBars} missing bars`).join("; ")}); fix the data or pass allowDataGaps`,
    );
  }

  const equity: EquityPoint[] = [];
  const decisions: DecisionRecord[] = [];
  const initialEquity = broker.account().equity;
  let step = 0;

  for (const now of timeline) {
    step += 1;
    clock.set(now);

    // 1. The bars that closed exactly now.
    const items: { symbol: string; bar: Bar }[] = [];
    for (const symbol of symbols) {
      const bar = data.barsAsOf(symbol, now, 1)[0];
      if (bar !== undefined && bar.closeTs === now) items.push({ symbol, bar });
    }
    try {
      broker.processBars(items);
    } catch (e) {
      throw new ReplayError("BROKER_ERROR", message(e), step, now);
    }
    const account = broker.account();
    equity.push({
      ts: now,
      day: account.day ?? utcDay(now),
      equity: account.equity,
      grossExposure: account.grossExposure,
    });

    // 2. The strategy sees the world as of now. A swallowed look-ahead still fails the run.
    const violations: string[] = [];
    const ctx: StrategyContext = Object.freeze({
      now,
      step,
      data: new PointInTimeData(data, now, (m) => violations.push(m)),
      account,
      position: (symbol: string) => broker.position(symbol),
      openOrders: (symbol?: string) => broker.openOrders(symbol),
    });
    let raw: unknown;
    try {
      raw = await strategy.onBars(ctx);
    } catch (e) {
      if (e instanceof LookAheadError) throw new ReplayError("LOOK_AHEAD", e.message, step, now);
      throw new ReplayError(
        "STRATEGY_ERROR",
        `strategy ${strategy.id} failed: ${message(e)}`,
        step,
        now,
      );
    }
    if (violations.length > 0) {
      throw new ReplayError("LOOK_AHEAD", violations[0] as string, step, now);
    }
    const parsed = IntentsSchema.safeParse(raw ?? []);
    if (!parsed.success) {
      throw new ReplayError(
        "BAD_INTENT",
        `strategy ${strategy.id} returned something that is not a list of intents: ${parsed.error.issues[0]?.message ?? "invalid"}`,
        step,
        now,
      );
    }

    // 3. Its orders go to the broker, through the risk gate; they can only match later bars.
    for (const intent of parsed.data) {
      if ("cancel" in intent) {
        const r = broker.cancel(intent.cancel);
        decisions.push({
          step,
          at: now,
          kind: "cancel",
          result: r.status,
          ...(r.status !== "unknown" ? { orderId: r.order.id } : {}),
        });
        continue;
      }
      const key = intent.order["idempotencyKey"];
      const r = broker.submit(intent.order);
      decisions.push({
        step,
        at: now,
        kind: "order",
        ...(typeof key === "string" ? { idempotencyKey: key } : {}),
        result: r.status,
        ...(r.status !== "rejected" ? { orderId: r.order.id } : {}),
        ...(r.status === "rejected" ? { reasons: r.reasons.map((x) => x.code) } : {}),
      });
    }
  }

  const finalAccount = broker.account();
  const closedTrades = broker.closedTrades();
  const events = broker.events();
  const reconciliation = broker.reconcile();
  return {
    strategyId: strategy.id,
    steps: step,
    from: first,
    to: lastT,
    initialEquity,
    account: finalAccount,
    fills: broker.fills(),
    closedTrades,
    equity,
    events,
    decisions,
    reconciliation,
    gateBypasses: broker.gateBypasses(),
    dataQuality: quality,
    digest: digest({ books: broker.stateDigest(), decisions, equity }),
  };
}
