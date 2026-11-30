// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors. Written from scratch for this repository.

/**
 * Exact fixed-point helpers. Cash, prices, quantities and P&L are bigint integers in a stated
 * scale; decimal strings appear only at the boundary (config, CSV, JSON). There is no floating
 * point anywhere in this file. Rates in basis points are held as integers of 1e-4 bps, so
 * "1.5 bps" is 15000n and applying it is one multiply and one rounded divide.
 */

export type Rounding = "floor" | "ceil" | "half-away";

export class DecimalError extends Error {
  override name = "DecimalError";
}

export const MAX_SCALE = 36;
const MAX_DECIMAL_CHARS = 64;
const DECIMAL_RE = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/;

export const pow10 = (n: number): bigint => {
  if (!Number.isInteger(n) || n < 0 || n > 120) throw new DecimalError(`pow10: bad exponent ${n}`);
  return 10n ** BigInt(n);
};

export const absBig = (x: bigint): bigint => (x < 0n ? -x : x);
export const minBig = (a: bigint, b: bigint): bigint => (a < b ? a : b);
export const maxBig = (a: bigint, b: bigint): bigint => (a > b ? a : b);
export const signBig = (x: bigint): -1n | 0n | 1n => (x < 0n ? -1n : x > 0n ? 1n : 0n);

/** n / d rounded as requested. d must be positive. Rounding never depends on platform floats. */
export function divRound(n: bigint, d: bigint, mode: Rounding): bigint {
  if (d <= 0n) throw new DecimalError("divRound: divisor must be positive");
  const q = n / d; // bigint division truncates toward zero
  const r = n % d; // carries the sign of n
  if (r === 0n) return q;
  switch (mode) {
    case "floor":
      return r < 0n ? q - 1n : q;
    case "ceil":
      return r > 0n ? q + 1n : q;
    case "half-away":
      // Ties go away from zero: |2r| >= d moves one step further from zero.
      return absBig(r) * 2n >= d ? (r < 0n ? q - 1n : q + 1n) : q;
  }
}

export interface Decimal {
  /** value = units / 10^scale */
  readonly units: bigint;
  readonly scale: number;
}

/**
 * Strict decimal: optional minus, no plus sign, no exponent, no leading zeros, no whitespace.
 * Trailing zeros in the fraction are dropped, so "0.50" has scale 1.
 */
export function parseDecimal(input: unknown, what = "value"): Decimal {
  if (typeof input !== "string" || input.length === 0 || input.length > MAX_DECIMAL_CHARS) {
    throw new DecimalError(`${what}: expected a decimal string`);
  }
  const m = DECIMAL_RE.exec(input);
  if (!m) throw new DecimalError(`${what}: not a plain decimal number`);
  const frac = (m[3] ?? "").replace(/0+$/, "");
  if (frac.length > MAX_SCALE) throw new DecimalError(`${what}: more than ${MAX_SCALE} decimals`);
  const units = BigInt(`${m[2]}${frac}`);
  return { units: m[1] === "-" ? -units : units, scale: frac.length };
}

/** Parse and express at exactly `scale` decimals. Throws if that would drop a non-zero digit. */
export function toUnits(input: unknown, scale: number, what = "value"): bigint {
  const d = parseDecimal(input, what);
  if (d.scale > scale) {
    throw new DecimalError(`${what}: has more than ${scale} decimal places`);
  }
  return d.units * pow10(scale - d.scale);
}

/** Exact decimal string for `units` at `scale` decimals, trailing zeros kept: (12300n, 2) is "123.00". */
export function formatUnits(units: bigint, scale: number): string {
  const neg = units < 0n;
  let s = absBig(units).toString();
  if (scale > 0) {
    s = s.padStart(scale + 1, "0");
    s = `${s.slice(0, -scale)}.${s.slice(-scale)}`;
  }
  return neg ? `-${s}` : s;
}

/** Display only: "-1,234.50 USD". Deterministic (no locale). */
export function formatMoney(minor: bigint, scale: number, currency: string): string {
  const plain = formatUnits(minor, scale);
  const neg = plain.startsWith("-");
  const [int = "0", frac] = (neg ? plain.slice(1) : plain).split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}${grouped}${frac !== undefined ? `.${frac}` : ""} ${currency}`;
}

/** A string of integer minor units, as used by Money.amountMinor in @hades/schemas. */
export function parseMinorUnits(input: unknown, what = "amount"): bigint {
  if (typeof input !== "string" || !/^-?(0|[1-9]\d{0,40})$/.test(input)) {
    throw new DecimalError(`${what}: expected a decimal string of integer minor units`);
  }
  return BigInt(input);
}

// ---------------------------------------------------------------------------------------------
// Basis points. 1 unit = 0.0001 bps = 1e-8 as a fraction.
// ---------------------------------------------------------------------------------------------

export const BPS_SCALE = 4;
export const BPS_DENOM = 10n ** BigInt(BPS_SCALE + 4);
export const WHOLE_BPS = 10n ** BigInt(BPS_SCALE); // 1 bps in bps units

/**
 * Accepts a decimal string or a number with at most four decimals ("1.5", 0.35). The number path
 * is a config convenience: it is converted once, at the boundary, and never used for cash.
 */
export function parseBps(input: unknown, what = "bps"): bigint {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0)
      throw new DecimalError(`${what}: expected a non-negative number`);
    const fixed = input.toFixed(BPS_SCALE);
    if (Math.abs(Number(fixed) - input) > 1e-9 * Math.max(1, input)) {
      throw new DecimalError(`${what}: at most ${BPS_SCALE} decimals`);
    }
    return toUnits(fixed, BPS_SCALE, what);
  }
  const units = toUnits(input, BPS_SCALE, what);
  if (units < 0n) throw new DecimalError(`${what}: must not be negative`);
  return units;
}

/** amount x bps, rounded. */
export const applyBps = (amount: bigint, bps: bigint, mode: Rounding): bigint =>
  divRound(amount * bps, BPS_DENOM, mode);

export const ceilToMultiple = (x: bigint, step: bigint): bigint => ((x + step - 1n) / step) * step;
export const floorToMultiple = (x: bigint, step: bigint): bigint => (x / step) * step;
