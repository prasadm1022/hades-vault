/**
 * Money arithmetic. Everything is a bigint count of minor units; strings and the schema `Money`
 * shape exist only at the boundary (`toMinor`, `fromMinor`, `formatMoney`, `parseDecimal`).
 * There is no floating point anywhere in this package.
 */
import { Money } from "@hades/schemas";
import { LedgerError } from "./errors";

/** Largest absolute amount the ledger accepts on one line: 10^38 minor units. */
export const MAX_AMOUNT_MINOR: bigint = 10n ** 38n;

/** Cap on digits when parsing, so a hostile string cannot make BigInt work for long. */
const MAX_DIGITS = 80;

/** ISO 4217 minor units for common fiat currencies, plus a few common crypto scales. */
export const DEFAULT_CURRENCY_SCALES: Readonly<Record<string, number>> = Object.freeze({
  USD: 2,
  EUR: 2,
  GBP: 2,
  CHF: 2,
  CAD: 2,
  AUD: 2,
  NZD: 2,
  SEK: 2,
  NOK: 2,
  DKK: 2,
  PLN: 2,
  CZK: 2,
  HUF: 2,
  INR: 2,
  CNY: 2,
  HKD: 2,
  SGD: 2,
  MXN: 2,
  BRL: 2,
  ZAR: 2,
  AED: 2,
  JPY: 0,
  KRW: 0,
  VND: 0,
  CLP: 0,
  ISK: 0,
  KWD: 3,
  BHD: 3,
  OMR: 3,
  JOD: 3,
  TND: 3,
  BTC: 8,
  USDC: 6,
  USDT: 6,
  ETH: 18,
});

export const pow10 = (n: number): bigint => {
  if (!Number.isInteger(n) || n < 0 || n > 36) {
    throw new LedgerError("INVALID_INPUT", `scale must be an integer from 0 to 36, got ${n}`);
  }
  return 10n ** BigInt(n);
};

const assertScale = (scale: number): void => {
  pow10(scale);
};

/**
 * Parse a plain decimal such as "12.34" into minor units at `scale`.
 * Strict on purpose: optional leading "-", no "+", no exponent, no thousands separators, no
 * leading zeros ("007"), no negative zero, no whitespace, and at most `scale` fractional digits
 * (excess precision is rejected, even when the extra digits are zeros).
 */
export function parseDecimal(text: string, scale: number): bigint {
  assertScale(scale);
  if (typeof text !== "string" || text.length > MAX_DIGITS + 2) {
    throw new LedgerError("INVALID_INPUT", "decimal amount is not a string of sane length");
  }
  const m = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/.exec(text);
  if (!m) throw new LedgerError("INVALID_INPUT", `not a plain decimal amount: "${text}"`);
  const neg = m[1] === "-";
  const whole = m[2] ?? "0";
  const frac = m[3] ?? "";
  if (frac.length > scale) {
    throw new LedgerError(
      "INVALID_INPUT",
      `"${text}" has ${frac.length} decimal places but the currency allows ${scale}`,
    );
  }
  const minor = BigInt(whole + frac.padEnd(scale, "0"));
  if (neg && minor === 0n) {
    throw new LedgerError("INVALID_INPUT", `negative zero is not a valid amount: "${text}"`);
  }
  return neg ? -minor : minor;
}

const group3 = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** Format minor units as a plain decimal at `scale`. `group` adds "," thousands separators. */
export function formatDecimal(minor: bigint, scale: number, opts?: { group?: boolean }): string {
  assertScale(scale);
  const neg = minor < 0n;
  const abs = neg ? -minor : minor;
  const digits = abs.toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const frac = digits.slice(digits.length - scale);
  const w = opts?.group ? group3(whole) : whole;
  return `${neg ? "-" : ""}${w}${scale > 0 ? `.${frac}` : ""}`;
}

/** Schema `Money` to minor units. Validates the shape; the sign is kept (a Money may be negative). */
export function toMinor(m: Money): bigint {
  const parsed = Money.safeParse(m);
  if (!parsed.success) throw new LedgerError("INVALID_INPUT", "not a valid Money value");
  if (parsed.data.amountMinor.length > MAX_DIGITS) {
    throw new LedgerError("INVALID_INPUT", "amountMinor has too many digits");
  }
  return BigInt(parsed.data.amountMinor);
}

/** Minor units to the schema `Money` shape. */
export function fromMinor(minor: bigint, currency: string, scale: number): Money {
  assertScale(scale);
  const parsed = Money.safeParse({ amountMinor: minor.toString(), currency, scale });
  if (!parsed.success) throw new LedgerError("INVALID_INPUT", `not a valid currency: ${currency}`);
  return parsed.data;
}

/** Human-readable, e.g. "-1,234.50 USD". */
export function formatMoney(m: Money, opts?: { group?: boolean }): string {
  return `${formatDecimal(toMinor(m), m.scale, opts)} ${m.currency}`;
}

/**
 * Build a Money from a decimal string. Scale comes from `scale`, else the default table;
 * an unknown currency without an explicit scale is an error (no guessing).
 */
export function money(decimal: string, currency: string, scale?: number): Money {
  const s = scale ?? DEFAULT_CURRENCY_SCALES[currency];
  if (s === undefined) {
    throw new LedgerError("UNKNOWN_CURRENCY", `no known scale for currency ${currency}`);
  }
  return fromMinor(parseDecimal(decimal, s), currency, s);
}

export type Rounding = "half-up" | "half-even" | "down" | "up";

const abs = (n: bigint): bigint => (n < 0n ? -n : n);

/**
 * `value * numerator / denominator` rounded to an integer, exactly (no floats).
 * "half-up" and "up" round away from zero, "down" truncates toward zero, "half-even" is banker's.
 * Example: VAT at 20% on 1,050 minor units is `mulDiv(1050n, 2000n, 10000n)`.
 */
export function mulDiv(
  value: bigint,
  numerator: bigint,
  denominator: bigint,
  rounding: Rounding = "half-up",
): bigint {
  if (denominator === 0n) throw new LedgerError("INVALID_INPUT", "division by zero");
  // The result is negative when an odd number of the three operands are negative.
  const negative = [value, numerator, denominator].filter((n) => n < 0n).length % 2 === 1;
  const a = abs(value) * abs(numerator);
  const d = abs(denominator);
  let q = a / d;
  const r = a % d;
  if (r !== 0n) {
    const twice = r * 2n;
    switch (rounding) {
      case "down":
        break;
      case "up":
        q += 1n;
        break;
      case "half-up":
        if (twice >= d) q += 1n;
        break;
      case "half-even":
        if (twice > d || (twice === d && q % 2n === 1n)) q += 1n;
        break;
    }
  }
  return negative ? -q : q;
}

/**
 * Split `total` across `weights` so the parts add up to `total` exactly (largest-remainder
 * method; ties go to the earlier weight). Weights are non-negative and must not all be zero.
 */
export function allocate(total: bigint, weights: readonly bigint[]): bigint[] {
  if (weights.length === 0) throw new LedgerError("INVALID_INPUT", "no weights to allocate over");
  let sum = 0n;
  for (const w of weights) {
    if (w < 0n) throw new LedgerError("INVALID_INPUT", "allocation weights must not be negative");
    sum += w;
  }
  if (sum === 0n) throw new LedgerError("INVALID_INPUT", "allocation weights must not all be zero");
  const negative = total < 0n;
  const t = abs(total);
  const parts = weights.map((w) => (t * w) / sum);
  const remainders = weights.map((w, i) => ({ i, r: (t * w) % sum }));
  let left = t - parts.reduce((a, b) => a + b, 0n);
  remainders.sort((x, y) => (x.r === y.r ? x.i - y.i : x.r > y.r ? -1 : 1));
  for (const { i } of remainders) {
    if (left === 0n) break;
    parts[i] = (parts[i] ?? 0n) + 1n;
    left -= 1n;
  }
  return negative ? parts.map((p) => -p) : parts;
}
