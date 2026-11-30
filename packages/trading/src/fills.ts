// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors. Written from scratch for this repository.

import { z } from "zod";
import {
  BPS_DENOM,
  DecimalError,
  WHOLE_BPS,
  applyBps,
  ceilToMultiple,
  divRound,
  floorToMultiple,
  minBig,
  parseBps,
  parseDecimal,
  parseMinorUnits,
  pow10,
  type Decimal,
} from "./decimal";
import type { Rng } from "./prng";
import { notionalMinor, type Bar, type ResolvedInstrument, type Side } from "./types";

/**
 * Boundary form of the cost model. Every field has a conservative default so a caller who sets
 * nothing still pays for trading; zero costs must be asked for explicitly.
 */
export const CostModelInput = z.strictObject({
  /** Base slippage on market and triggered-stop fills, in bps of the reference price. */
  slippageBps: z.union([z.number(), z.string()]).default(2),
  /** Extra slippage at 100% participation of the bar volume; scales linearly with participation. */
  impactBps: z.union([z.number(), z.string()]).default(0),
  /** Upper bound of extra random slippage drawn from the seeded PRNG; 0 turns randomness off. */
  jitterBps: z.union([z.number(), z.string()]).default(0),
  /** Largest share of a bar's volume one order may take, in whole bps (1000 = 10%). */
  maxParticipationBps: z.int().min(1).max(10_000).default(1_000),
  /** Proportional fee on notional, in bps. */
  feeBps: z.union([z.number(), z.string()]).default(1),
  /** Fee per whole unit of quantity, in major currency units, e.g. "0.005" per share. */
  feePerUnit: z.string().default("0"),
  /** Minimum fee per fill, in minor units. */
  minFee: z.string().default("0"),
  /**
   * "trade-through" (default): a resting limit fills only if the bar trades strictly through it,
   * which is conservative because queue position is unknown. "touch" fills when price reaches it.
   */
  limitFillPolicy: z.enum(["trade-through", "touch"]).default("trade-through"),
});
export type CostModelInput = z.input<typeof CostModelInput>;

export interface CostModel {
  readonly slippageBps: bigint;
  readonly impactBps: bigint;
  readonly jitterBps: bigint;
  readonly maxParticipationBps: bigint;
  readonly feeBps: bigint;
  readonly feePerUnit: Decimal;
  readonly minFee: bigint;
  readonly limitFillPolicy: "trade-through" | "touch";
}

export function parseCostModel(input: unknown = {}): CostModel {
  const c = CostModelInput.parse(input);
  const slippageBps = parseBps(c.slippageBps, "slippageBps");
  const impactBps = parseBps(c.impactBps, "impactBps");
  const jitterBps = parseBps(c.jitterBps, "jitterBps");
  const feeBps = parseBps(c.feeBps, "feeBps");
  // Slippage of 100% of price or more makes no sense and would give non-positive sell prices.
  if (slippageBps + impactBps + jitterBps >= 50n * WHOLE_BPS * 100n) {
    throw new DecimalError("total slippage must be below 50%");
  }
  if (jitterBps > 1_000n * WHOLE_BPS) throw new DecimalError("jitterBps must be at most 1000");
  const feePerUnit = parseDecimal(c.feePerUnit, "feePerUnit");
  if (feePerUnit.units < 0n) throw new DecimalError("feePerUnit must not be negative");
  return Object.freeze({
    slippageBps,
    impactBps,
    jitterBps,
    maxParticipationBps: BigInt(c.maxParticipationBps),
    feeBps,
    feePerUnit,
    minFee: parseMinorUnits(c.minFee, "minFee"),
    limitFillPolicy: c.limitFillPolicy,
  });
}

/** The part of an order the matcher needs. */
export interface WorkingOrder {
  readonly side: Side;
  readonly type: "market" | "limit" | "stop";
  readonly remaining: bigint;
  readonly limitPrice?: bigint;
  readonly stopPrice?: bigint;
  readonly triggered: boolean;
  /** An order can only match bars that open at or after this time (no filling in the past). */
  readonly eligibleFromMs: number;
}

export interface FillOutcome {
  readonly qty: bigint;
  readonly price: bigint;
  readonly refPrice: bigint;
  readonly notional: bigint;
  readonly fee: bigint;
  readonly slippageCost: bigint;
}

export type NoFillReason =
  "not-yet-eligible" | "no-volume" | "limit-not-reached" | "stop-not-triggered" | "below-lot";

export interface MatchResult {
  readonly fill?: FillOutcome;
  readonly reason?: NoFillReason;
  /** Whether the order is a triggered stop after this bar, even if nothing filled. */
  readonly triggered: boolean;
}

export interface FillContext {
  readonly instrument: ResolvedInstrument;
  readonly currencyScale: number;
  readonly model: CostModel;
  readonly rng: Rng;
}

/**
 * Fee for one fill: proportional part rounded up, plus per-unit part rounded up, floored at the
 * minimum. Rounding up means a fee is never under-charged by a fraction of a minor unit.
 */
export function feeFor(ctx: FillContext, qty: bigint, notional: bigint): bigint {
  const { model, instrument, currencyScale } = ctx;
  const prop = applyBps(notional, model.feeBps, "ceil");
  const perUnit = divRound(
    qty * model.feePerUnit.units * pow10(currencyScale),
    pow10(instrument.qtyScale + model.feePerUnit.scale),
    "ceil",
  );
  const total = prop + perUnit;
  return total < model.minFee ? model.minFee : total;
}

/**
 * Match one working order against one completed bar.
 *
 * Rules (all against the trader when in doubt):
 * - Market: fills at the open, plus slippage.
 * - Stop: triggers when the bar reaches the stop. If the bar opens beyond the stop (a gap) the
 *   reference is the open, not the stop, so a gap through a stop costs what it really cost. After
 *   triggering it is a market order: slippage applies and any remainder keeps filling at later opens.
 * - Limit: if the bar opens at or better than the limit it fills at the open (price improvement);
 *   otherwise it fills at the limit once the bar trades through it (policy-dependent). No slippage.
 * - Size per bar is capped at maxParticipationBps of the bar volume, rounded down to whole lots, so
 *   large orders fill in pieces over several bars. A zero-volume bar fills nothing.
 * - Slippage = base + impact x participation + seeded jitter, and the price is rounded to the tick
 *   grid against the trader (up for buys, down for sells).
 */
export function matchOrder(order: WorkingOrder, bar: Bar, ctx: FillContext): MatchResult {
  const { instrument: inst, model } = ctx;
  const buy = order.side === "buy";
  let triggered = order.triggered;

  if (Date.parse(bar.ts) < order.eligibleFromMs) {
    return { reason: "not-yet-eligible", triggered };
  }
  if (bar.volume <= 0n) return { reason: "no-volume", triggered };

  let ref: bigint;
  let slips = true;
  if (order.type === "market") {
    ref = bar.open;
  } else if (order.type === "stop") {
    const stop = order.stopPrice;
    if (stop === undefined) throw new DecimalError("stop order without stopPrice");
    if (triggered) {
      ref = bar.open;
    } else {
      const hit = buy ? bar.high >= stop : bar.low <= stop;
      if (!hit) return { reason: "stop-not-triggered", triggered };
      triggered = true;
      const gapped = buy ? bar.open >= stop : bar.open <= stop;
      ref = gapped ? bar.open : stop;
    }
  } else {
    const limit = order.limitPrice;
    if (limit === undefined) throw new DecimalError("limit order without limitPrice");
    slips = false;
    const marketableAtOpen = buy ? bar.open <= limit : bar.open >= limit;
    if (marketableAtOpen) {
      ref = bar.open;
    } else {
      const strict = model.limitFillPolicy === "trade-through";
      const reached = buy
        ? strict
          ? bar.low < limit
          : bar.low <= limit
        : strict
          ? bar.high > limit
          : bar.high >= limit;
      if (!reached) return { reason: "limit-not-reached", triggered };
      ref = limit;
    }
  }

  const cap = floorToMultiple((bar.volume * model.maxParticipationBps) / 10_000n, inst.lotUnits);
  const qty = minBig(order.remaining, cap);
  if (qty < inst.lotUnits) return { reason: "below-lot", triggered };

  let price: bigint;
  if (slips) {
    let slip = model.slippageBps + divRound(model.impactBps * qty, bar.volume, "ceil");
    if (model.jitterBps > 0n) slip += BigInt(ctx.rng.nextInt(Number(model.jitterBps) + 1));
    price = buy
      ? ceilToMultiple(divRound(ref * (BPS_DENOM + slip), BPS_DENOM, "ceil"), inst.tickUnits)
      : floorToMultiple(divRound(ref * (BPS_DENOM - slip), BPS_DENOM, "floor"), inst.tickUnits);
  } else {
    price = buy ? ceilToMultiple(ref, inst.tickUnits) : floorToMultiple(ref, inst.tickUnits);
    const limit = order.limitPrice as bigint;
    // A limit order never pays more (buy) or receives less (sell) than its limit.
    price = buy ? minBig(price, limit) : price < limit ? limit : price;
  }
  if (price < inst.tickUnits) price = inst.tickUnits;

  const notional = notionalMinor(inst, ctx.currencyScale, qty, price);
  const refNotional = notionalMinor(inst, ctx.currencyScale, qty, ref);
  const slippageCost = buy ? notional - refNotional : refNotional - notional;
  return {
    fill: {
      qty,
      price,
      refPrice: ref,
      notional,
      fee: feeFor(ctx, qty, notional),
      slippageCost: slippageCost < 0n ? 0n : slippageCost,
    },
    triggered,
  };
}
