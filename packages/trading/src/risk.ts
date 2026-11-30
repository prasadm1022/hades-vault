// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors. Written from scratch for this repository.

import { z } from "zod";
import { canonicalJson, sha256Hex } from "@hades/schemas";
import {
  BPS_DENOM,
  DecimalError,
  absBig,
  formatUnits,
  minBig,
  parseBps,
  parseMinorUnits,
} from "./decimal";
import {
  MinorUnits,
  notionalMinor,
  type ResolvedInstrument,
  type Side,
  type OrderType,
} from "./types";

/**
 * Hard limits for the paper desk. There are no defaults: every limit must be stated, so a missing
 * field is a startup error rather than an unlimited desk. Money limits are decimal strings of
 * integer minor units, like Money.amountMinor in @hades/schemas.
 */
export const RiskLimitsInput = z.strictObject({
  /** Largest absolute position in one symbol, as notional. */
  maxPositionNotional: MinorUnits,
  /** Largest sum of absolute position notionals across symbols. */
  maxGrossExposure: MinorUnits,
  /** Trading halts for the session day once equity falls this far below the day's opening equity. */
  maxLossPerDay: MinorUnits,
  /** Orders accepted per session day. Risk-reducing orders are counted but never blocked by it. */
  maxOrdersPerDay: z.int().min(1).max(1_000_000),
  /** Largest loss at the declared stop, as bps of equity, for any order that adds risk. */
  maxRiskPerTradeBps: z.union([z.number(), z.string()]),
  /** When halted, still accept orders that only reduce an existing position (default true). */
  allowReduceOnlyWhenHalted: z.boolean().default(true),
});
export type RiskLimitsInput = z.input<typeof RiskLimitsInput>;

export interface RiskLimits {
  readonly maxPositionNotional: bigint;
  readonly maxGrossExposure: bigint;
  readonly maxLossPerDay: bigint;
  readonly maxOrdersPerDay: number;
  /** In bps units (see parseBps). */
  readonly maxRiskPerTradeBps: bigint;
  readonly allowReduceOnlyWhenHalted: boolean;
}

export function parseRiskLimits(input: unknown): RiskLimits {
  const r = RiskLimitsInput.parse(input);
  const limits: RiskLimits = {
    maxPositionNotional: parseMinorUnits(r.maxPositionNotional),
    maxGrossExposure: parseMinorUnits(r.maxGrossExposure),
    maxLossPerDay: parseMinorUnits(r.maxLossPerDay),
    maxOrdersPerDay: r.maxOrdersPerDay,
    maxRiskPerTradeBps: parseBps(r.maxRiskPerTradeBps, "maxRiskPerTradeBps"),
    allowReduceOnlyWhenHalted: r.allowReduceOnlyWhenHalted,
  };
  // A zero limit is almost certainly a mistake; to stop trading, use the kill switch.
  for (const k of [
    "maxPositionNotional",
    "maxGrossExposure",
    "maxLossPerDay",
    "maxRiskPerTradeBps",
  ] as const) {
    if (limits[k] <= 0n) throw new DecimalError(`${k} must be positive`);
  }
  if (limits.maxRiskPerTradeBps > 10_000n * 10_000n)
    throw new DecimalError("maxRiskPerTradeBps cannot exceed 10000");
  return Object.freeze(limits);
}

/**
 * The tightest of several limit sets (department ceiling, desk limits, a ticket's limits). It can
 * only narrow, never widen, in line with how grants are intersected elsewhere.
 */
export function intersectLimits(first: RiskLimits, ...rest: RiskLimits[]): RiskLimits {
  return rest.reduce<RiskLimits>(
    (a, b) =>
      Object.freeze({
        maxPositionNotional: minBig(a.maxPositionNotional, b.maxPositionNotional),
        maxGrossExposure: minBig(a.maxGrossExposure, b.maxGrossExposure),
        maxLossPerDay: minBig(a.maxLossPerDay, b.maxLossPerDay),
        maxOrdersPerDay: Math.min(a.maxOrdersPerDay, b.maxOrdersPerDay),
        maxRiskPerTradeBps: minBig(a.maxRiskPerTradeBps, b.maxRiskPerTradeBps),
        allowReduceOnlyWhenHalted: a.allowReduceOnlyWhenHalted && b.allowReduceOnlyWhenHalted,
      }),
    first,
  );
}

export type RiskCode =
  | "KILL_SWITCH"
  | "DAILY_LOSS_HALT"
  | "MAX_ORDERS_PER_DAY"
  | "SHORT_NOT_ALLOWED"
  | "NO_EQUITY"
  | "NO_REFERENCE_PRICE"
  | "INSUFFICIENT_CASH"
  | "MAX_POSITION_NOTIONAL"
  | "MAX_GROSS_EXPOSURE"
  | "MISSING_RISK_STOP"
  | "INVALID_RISK_STOP"
  | "MAX_RISK_PER_TRADE";

export interface RiskViolation {
  readonly code: RiskCode;
  /** Human-readable reason, safe to show and to log. */
  readonly message: string;
  /** The limit and the observed value as decimal strings, when the check is numeric. */
  readonly limit?: string;
  readonly observed?: string;
}

export interface GateOrder {
  readonly symbol: string;
  readonly side: Side;
  readonly type: OrderType;
  readonly qty: bigint;
  readonly limitPrice?: bigint;
  readonly stopPrice?: bigint;
  readonly riskStopPrice?: bigint;
}

/** What the broker knows at the moment of the check. The gate never looks anything up itself. */
export interface RiskContext {
  readonly instrument: ResolvedInstrument;
  readonly currencyScale: number;
  readonly equity: bigint;
  /** Cash not already reserved by open buy orders. */
  readonly cashAvailable: bigint;
  readonly killed: boolean;
  readonly allowShort: boolean;
  /** Signed quantity held in this symbol. */
  readonly position: bigint;
  readonly pendingBuyQty: bigint;
  readonly pendingSellQty: bigint;
  readonly markPrice: bigint | undefined;
  /** Worst-case notional of every other symbol if all its open orders fill. */
  readonly worstCaseOthers: bigint;
  readonly estimateFee: (qty: bigint, price: bigint) => bigint;
}

export type RiskDecision =
  | {
      readonly approved: true;
      /** The order can only shrink an existing position. */
      readonly reduceOnly: boolean;
      /** Receipt the broker requires before it queues an order; binds this exact order. */
      readonly stamp: string;
    }
  | { readonly approved: false; readonly violations: readonly RiskViolation[] };

/**
 * The gate every order passes before the broker queues it. `check` does not change state;
 * `commit` counts an order that was queued. Trading halts for the day when equity falls
 * `maxLossPerDay` below the day's opening equity and stays halted until the next session day.
 */
export class RiskGate {
  readonly limits: RiskLimits;
  readonly #id: string;
  #day: string | undefined;
  #dayStartEquity = 0n;
  #ordersToday = 0;
  #halt: { reason: string } | undefined;
  #seq = 0;
  readonly #stamps = new Set<string>();

  constructor(limits: RiskLimits, id = "risk-gate") {
    this.limits = limits;
    this.#id = id;
  }

  get state(): {
    day: string | undefined;
    dayStartEquity: bigint;
    ordersToday: number;
    halted: boolean;
    haltReason: string | undefined;
  } {
    return {
      day: this.#day,
      dayStartEquity: this.#dayStartEquity,
      ordersToday: this.#ordersToday,
      halted: this.#halt !== undefined,
      haltReason: this.#halt?.reason,
    };
  }

  /** Start (or continue) a session day. A new day resets the order count and the halt. */
  beginDay(day: string, equity: bigint): void {
    if (this.#day !== undefined && day < this.#day)
      throw new RangeError("session days cannot go backwards");
    if (day === this.#day) return;
    this.#day = day;
    this.#dayStartEquity = equity;
    this.#ordersToday = 0;
    this.#halt = undefined;
  }

  /** Feed the latest mark-to-market equity. Returns true the moment the daily loss limit trips. */
  observeEquity(equity: bigint): boolean {
    if (this.#day === undefined || this.#halt) return false;
    const loss = this.#dayStartEquity - equity;
    if (loss >= this.limits.maxLossPerDay) {
      this.#halt = {
        reason: `daily loss ${formatUnits(loss, 0)} reached the limit ${formatUnits(this.limits.maxLossPerDay, 0)} (minor units)`,
      };
      return true;
    }
    return false;
  }

  check(order: GateOrder, ctx: RiskContext): RiskDecision {
    const out: RiskViolation[] = [];
    const add = (code: RiskCode, message: string, limit?: bigint, observed?: bigint) =>
      out.push({
        code,
        message,
        ...(limit !== undefined ? { limit: limit.toString() } : {}),
        ...(observed !== undefined ? { observed: observed.toString() } : {}),
      });
    if (ctx.killed) {
      return {
        approved: false,
        violations: [
          { code: "KILL_SWITCH", message: "the kill switch is engaged; no orders are accepted" },
        ],
      };
    }

    const inst = ctx.instrument;
    const buy = order.side === "buy";
    const pos = ctx.position;
    const reducing = (pos > 0n && !buy) || (pos < 0n && buy);
    // An order that is no bigger than the position can only shrink it: the broker caps such an
    // order at the live position when it fills, so a stop and a take-profit can sit side by side
    // and neither can flip the position. Anything bigger is treated as an entry.
    const reduceOnly = reducing && order.qty <= absBig(pos);

    if (this.#halt && !(reduceOnly && this.limits.allowReduceOnlyWhenHalted)) {
      add("DAILY_LOSS_HALT", `trading is halted for the day: ${this.#halt.reason}`);
    }
    if (!reduceOnly && this.#ordersToday >= this.limits.maxOrdersPerDay) {
      add(
        "MAX_ORDERS_PER_DAY",
        "order count for the day reached the limit",
        BigInt(this.limits.maxOrdersPerDay),
        BigInt(this.#ordersToday),
      );
    }

    if (!reduceOnly) {
      if (!buy && !ctx.allowShort && pos - ctx.pendingSellQty - order.qty < 0n) {
        add(
          "SHORT_NOT_ALLOWED",
          "this order would sell more than is held and short selling is off",
        );
      }
      const ref =
        order.type === "limit"
          ? order.limitPrice
          : order.type === "stop"
            ? order.stopPrice
            : ctx.markPrice;
      if (ctx.equity <= 0n) add("NO_EQUITY", "equity is not positive", 0n, ctx.equity);
      if (ref === undefined) {
        add(
          "NO_REFERENCE_PRICE",
          `no price known for ${order.symbol}, so exposure and risk cannot be checked`,
        );
      } else {
        const notional = notionalMinor(inst, ctx.currencyScale, order.qty, ref, "ceil");
        const needed = notional + ctx.estimateFee(order.qty, ref);
        if (buy && needed > ctx.cashAvailable) {
          add(
            "INSUFFICIENT_CASH",
            "not enough unreserved cash for this buy",
            ctx.cashAvailable,
            needed,
          );
        }
        const projected = buy
          ? pos + ctx.pendingBuyQty + order.qty
          : pos - ctx.pendingSellQty - order.qty;
        const projectedNotional = notionalMinor(
          inst,
          ctx.currencyScale,
          absBig(projected),
          ref,
          "ceil",
        );
        if (projectedNotional > this.limits.maxPositionNotional) {
          add(
            "MAX_POSITION_NOTIONAL",
            `position in ${order.symbol} would exceed the notional limit`,
            this.limits.maxPositionNotional,
            projectedNotional,
          );
        }
        if (ctx.worstCaseOthers + projectedNotional > this.limits.maxGrossExposure) {
          add(
            "MAX_GROSS_EXPOSURE",
            "gross exposure would exceed the limit",
            this.limits.maxGrossExposure,
            ctx.worstCaseOthers + projectedNotional,
          );
        }
        const stop = order.riskStopPrice;
        if (stop === undefined) {
          add(
            "MISSING_RISK_STOP",
            "an order that adds risk must declare riskStopPrice so its loss can be bounded",
          );
        } else if (buy ? stop >= ref : stop <= ref) {
          add(
            "INVALID_RISK_STOP",
            buy
              ? "riskStopPrice must be below the entry price for a buy"
              : "riskStopPrice must be above the entry price for a sell",
          );
        } else if (ctx.equity > 0n) {
          const risk = notionalMinor(
            inst,
            ctx.currencyScale,
            order.qty,
            absBig(ref - stop),
            "ceil",
          );
          // risk / equity <= maxRiskPerTradeBps / 1e4, kept in integers.
          if (risk * BPS_DENOM > ctx.equity * this.limits.maxRiskPerTradeBps) {
            add(
              "MAX_RISK_PER_TRADE",
              "loss at the declared stop exceeds the per-trade risk limit",
              (ctx.equity * this.limits.maxRiskPerTradeBps) / BPS_DENOM,
              risk,
            );
          }
        }
      }
    }

    if (out.length > 0) return { approved: false, violations: out };
    this.#seq += 1;
    const stamp = sha256Hex(
      canonicalJson({
        gate: this.#id,
        seq: this.#seq,
        day: this.#day ?? null,
        order: {
          symbol: order.symbol,
          side: order.side,
          type: order.type,
          qty: order.qty.toString(),
          limitPrice: order.limitPrice?.toString(),
          stopPrice: order.stopPrice?.toString(),
          riskStopPrice: order.riskStopPrice?.toString(),
        },
      }),
    );
    this.#stamps.add(stamp);
    return { approved: true, reduceOnly, stamp };
  }

  /** Count an order that was queued under `stamp`. */
  commit(stamp: string): void {
    if (!this.#stamps.has(stamp)) throw new Error("commit of a stamp this gate did not issue");
    this.#ordersToday += 1;
  }

  /** True only for a stamp this gate issued. Used to detect orders that skipped the gate. */
  issued(stamp: string): boolean {
    return this.#stamps.has(stamp);
  }
}
