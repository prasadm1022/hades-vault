// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors. Written from scratch for this repository.

import { z } from "zod";
import { CurrencyCode, Id } from "@hades/schemas";
import { DecimalError, parseDecimal, pow10, toUnits, divRound } from "./decimal";

// ---------------------------------------------------------------------------------------------
// Instruments
// ---------------------------------------------------------------------------------------------

export const SYMBOL_RE = /^[A-Z0-9][A-Z0-9._:/-]{0,31}$/;
const PositiveDecimalString = z
  .string()
  .regex(/^(0|[1-9]\d*)(\.\d+)?$/)
  .max(64);

/** Boundary form of an instrument. Everything is a decimal string; nothing is a float. */
export const InstrumentSpec = z.strictObject({
  symbol: z.string().regex(SYMBOL_RE),
  /** Smallest price increment, e.g. "0.01". Order prices must be multiples of it. */
  tickSize: PositiveDecimalString,
  /** Smallest quantity increment, e.g. "1" or "0.001". Order sizes must be multiples of it. */
  lotSize: PositiveDecimalString,
  currency: CurrencyCode,
  /** Decimals used to hold bar prices. Defaults to the decimals of tickSize; may only be larger. */
  priceDecimals: z.int().min(0).max(18).optional(),
  /** Decimals used to hold bar volumes. Defaults to the decimals of lotSize; may only be larger. */
  quantityDecimals: z.int().min(0).max(18).optional(),
});
export type InstrumentSpec = z.input<typeof InstrumentSpec>;

/**
 * Prices are bigint multiples of 10^-priceScale and quantities bigint multiples of 10^-qtyScale.
 * `tickUnits` and `lotUnits` are the tick and lot in those units.
 */
export interface ResolvedInstrument {
  readonly symbol: string;
  readonly currency: string;
  readonly tickSize: string;
  readonly lotSize: string;
  readonly priceScale: number;
  readonly tickUnits: bigint;
  readonly qtyScale: number;
  readonly lotUnits: bigint;
}

export function resolveInstrument(input: unknown): ResolvedInstrument {
  const spec = InstrumentSpec.parse(input);
  const tick = parseDecimal(spec.tickSize, "tickSize");
  const lot = parseDecimal(spec.lotSize, "lotSize");
  if (tick.units <= 0n) throw new DecimalError("tickSize must be positive");
  if (lot.units <= 0n) throw new DecimalError("lotSize must be positive");
  const priceScale = Math.max(tick.scale, spec.priceDecimals ?? 0);
  const qtyScale = Math.max(lot.scale, spec.quantityDecimals ?? 0);
  const tickUnits = tick.units * pow10(priceScale - tick.scale);
  const lotUnits = lot.units * pow10(qtyScale - lot.scale);
  return Object.freeze({
    symbol: spec.symbol,
    currency: spec.currency,
    tickSize: spec.tickSize,
    lotSize: spec.lotSize,
    priceScale,
    tickUnits,
    qtyScale,
    lotUnits,
  });
}

/**
 * Notional in currency minor units for `qty` units of quantity at `price` units of price.
 * Rounded half away from zero by default; callers pick a direction when it matters.
 */
export function notionalMinor(
  inst: ResolvedInstrument,
  currencyScale: number,
  qty: bigint,
  price: bigint,
  mode: "floor" | "ceil" | "half-away" = "half-away",
): bigint {
  const num = qty * price * pow10(currencyScale);
  const den = pow10(inst.qtyScale + inst.priceScale);
  return divRound(num, den, mode);
}

// ---------------------------------------------------------------------------------------------
// Bars
// ---------------------------------------------------------------------------------------------

/**
 * One OHLCV bar. `ts` is the bar's open time and `closeTs` its close time, both canonical UTC ISO
 * strings (`2024-01-02T00:00:00.000Z`) so string order is time order. A bar is only knowable at
 * `closeTs`; the replayer never shows it earlier.
 */
export interface Bar {
  readonly ts: string;
  readonly closeTs: string;
  readonly open: bigint;
  readonly high: bigint;
  readonly low: bigint;
  readonly close: bigint;
  readonly volume: bigint;
}

export function assertBarSane(bar: Bar, what = "bar"): void {
  const bad = (m: string): never => {
    throw new DecimalError(`${what} ${bar.ts}: ${m}`);
  };
  if (bar.open <= 0n || bar.high <= 0n || bar.low <= 0n || bar.close <= 0n)
    bad("prices must be positive");
  if (bar.high < bar.low) bad("high is below low");
  if (bar.open > bar.high || bar.open < bar.low) bad("open is outside the high-low range");
  if (bar.close > bar.high || bar.close < bar.low) bad("close is outside the high-low range");
  if (bar.volume < 0n) bad("volume is negative");
  if (!(bar.ts < bar.closeTs)) bad("closeTs must be after ts");
}

/** Canonical UTC ISO form, or throws. Date-only input means 00:00:00Z. */
export function canonicalTimestamp(input: string, what = "timestamp"): string {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input);
  const full =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})$/.exec(
      input,
    );
  const m = dateOnly ?? full;
  if (!m) throw new DecimalError(`${what}: not an ISO-8601 date or datetime with a zone`);
  const normalized = dateOnly
    ? `${input}T00:00:00.000Z`
    : `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? "00"}.${(m[7] ?? "").padEnd(3, "0")}${
        m[8]!.length === 5 && m[8] !== "Z" ? `${m[8]!.slice(0, 3)}:${m[8]!.slice(3)}` : m[8]
      }`;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) throw new DecimalError(`${what}: not a real date`);
  const iso = new Date(ms).toISOString();
  // A calendar roll-over ("2024-02-30") would still parse; require the date part to survive.
  const wantDate = `${m[1]}-${m[2]}-${m[3]}`;
  if (dateOnly || /Z$/.test(normalized)) {
    if (iso.slice(0, 10) !== wantDate) throw new DecimalError(`${what}: not a real calendar date`);
  } else {
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    if (d.toISOString().slice(0, 10) !== wantDate)
      throw new DecimalError(`${what}: not a real calendar date`);
  }
  return iso;
}

/** UTC calendar date of a canonical timestamp. Injectable wherever a session day matters. */
export const utcDay = (ts: string): string => ts.slice(0, 10);

// ---------------------------------------------------------------------------------------------
// Orders and fills
// ---------------------------------------------------------------------------------------------

export type Side = "buy" | "sell";
export type OrderType = "market" | "limit" | "stop";
export type TimeInForce = "day" | "gtc" | "ioc";
export type OrderStatus =
  "open" | "partially-filled" | "filled" | "cancelled" | "expired" | "rejected";

/** What a strategy or caller submits. Prices and sizes are decimal strings. */
export const OrderRequest = z
  .strictObject({
    /** Same key twice returns the first order; same key with a different order is rejected. */
    idempotencyKey: Id,
    symbol: z.string().regex(SYMBOL_RE),
    side: z.enum(["buy", "sell"]),
    type: z.enum(["market", "limit", "stop"]),
    qty: PositiveDecimalString,
    limitPrice: PositiveDecimalString.optional(),
    stopPrice: PositiveDecimalString.optional(),
    /**
     * For an order that opens or adds to a position: the price at which the idea is wrong. The
     * risk gate measures per-trade risk against it, and rejects entries that omit it.
     */
    riskStopPrice: PositiveDecimalString.optional(),
    timeInForce: z.enum(["day", "gtc", "ioc"]).default("day"),
    /** Free label, for example the strategy name. Never used for decisions. */
    note: z.string().max(200).optional(),
  })
  .superRefine((o, ctx) => {
    const need = (cond: boolean, path: string, message: string) => {
      if (!cond) ctx.addIssue({ code: "custom", path: [path], message });
    };
    if (o.type === "market") {
      need(o.limitPrice === undefined, "limitPrice", "market orders take no limitPrice");
      need(o.stopPrice === undefined, "stopPrice", "market orders take no stopPrice");
    } else if (o.type === "limit") {
      need(o.limitPrice !== undefined, "limitPrice", "limit orders need limitPrice");
      need(o.stopPrice === undefined, "stopPrice", "limit orders take no stopPrice");
    } else {
      need(o.stopPrice !== undefined, "stopPrice", "stop orders need stopPrice");
      need(o.limitPrice === undefined, "limitPrice", "stop orders take no limitPrice");
    }
  });
export type OrderRequest = z.input<typeof OrderRequest>;

export interface Order {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly symbol: string;
  readonly side: Side;
  readonly type: OrderType;
  readonly timeInForce: TimeInForce;
  readonly qty: bigint;
  readonly filledQty: bigint;
  readonly limitPrice?: bigint;
  readonly stopPrice?: bigint;
  readonly riskStopPrice?: bigint;
  /** A stop that has triggered behaves as a market order for what is left. */
  readonly triggered: boolean;
  readonly status: OrderStatus;
  readonly submittedAt: string;
  readonly updatedAt: string;
  /** Session day the order was accepted in. Day orders expire when the day changes. */
  readonly day: string;
  readonly note?: string;
  /** Receipt from RiskGate.check; the broker refuses to queue an order without one. */
  readonly gateStamp: string;
  /** Can only shrink the position it was accepted against; capped at the live position when it fills. */
  readonly reduceOnly: boolean;
  /** Why an order ended as cancelled or expired. */
  readonly statusReason?: string;
}

export interface Fill {
  readonly id: string;
  readonly orderId: string;
  readonly symbol: string;
  readonly side: Side;
  readonly qty: bigint;
  /** Price after slippage, on the tick grid. */
  readonly price: bigint;
  /** Price before slippage (open, trigger or limit). */
  readonly refPrice: bigint;
  /** price x qty in minor units. */
  readonly notional: bigint;
  readonly fee: bigint;
  /** Extra cost of slippage versus refPrice, in minor units. Gap loss is in the price, not here. */
  readonly slippageCost: bigint;
  /** Time the fill becomes known: the close of the bar it happened in. */
  readonly ts: string;
  /** Open time of that bar. Day attribution uses this. */
  readonly barTs: string;
  readonly day: string;
}

export interface ClosedTrade {
  readonly id: string;
  readonly symbol: string;
  /** Direction of the opening fills. */
  readonly direction: "long" | "short";
  readonly openedAt: string;
  readonly closedAt: string;
  /**
   * When the trade counts as settled. Trading lessons in the learning plane unlock only at or
   * after this time (Lesson.unlocksAt), so the outcome is final before anyone learns from it.
   */
  readonly settledAt: string;
  readonly day: string;
  readonly entryQty: bigint;
  /** Sum of opening notionals and of closing notionals, minor units. */
  readonly entryValue: bigint;
  readonly exitValue: bigint;
  /** Price P&L before fees. */
  readonly grossPnl: bigint;
  readonly fees: bigint;
  readonly slippageCost: bigint;
  /** grossPnl - fees. Slippage is already inside the fill prices. */
  readonly netPnl: bigint;
  readonly fillCount: number;
}

export interface EquityPoint {
  readonly ts: string;
  readonly day: string;
  readonly equity: bigint;
  readonly grossExposure: bigint;
}

export const MinorUnits = z.string().regex(/^(0|[1-9]\d{0,40})$/);

/** Config helper used by several modules. */
export function requirePositive(x: bigint, what: string): bigint {
  if (x <= 0n) throw new DecimalError(`${what} must be positive`);
  return x;
}

export const toBarUnits = (inst: ResolvedInstrument, s: string, what: string): bigint =>
  toUnits(s, inst.priceScale, what);
export const toQtyUnits = (inst: ResolvedInstrument, s: string, what: string): bigint =>
  toUnits(s, inst.qtyScale, what);
