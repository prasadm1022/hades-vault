import type { Money } from "@hades/schemas";
import { fail } from "./errors";

/**
 * Budgets are USD with scale 6 (micro-dollars), the same unit cost accounting reports runs in.
 * Arithmetic is bigint on the decimal strings; floats never touch money.
 */
export const USD_SCALE = 6;

export const usd = (micros: bigint | number | string): Money => {
  const v = typeof micros === "bigint" ? micros : BigInt(micros);
  return { amountMinor: v.toString(), currency: "USD", scale: USD_SCALE };
};

/** Whole dollars, for tests and config: usdDollars(500) is $500.000000. */
export const usdDollars = (dollars: number | bigint): Money =>
  usd(BigInt(dollars) * 10n ** BigInt(USD_SCALE));

export const assertUsdMicros = (m: Money, what: string): bigint => {
  if (m.currency !== "USD" || m.scale !== USD_SCALE) {
    fail("invalid-input", `${what} must be USD with scale ${USD_SCALE}`);
  }
  return BigInt(m.amountMinor);
};

export const micros = (m: Money): bigint => BigInt(m.amountMinor);

/** Human form for card facts, e.g. "USD 12.500000". */
export const formatUsd = (m: Money): string => {
  const v = BigInt(m.amountMinor);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const unit = 10n ** BigInt(m.scale);
  const whole = abs / unit;
  const frac = (abs % unit).toString().padStart(m.scale, "0");
  return `${m.currency} ${neg ? "-" : ""}${whole}${m.scale ? `.${frac}` : ""}`;
};

export const absBig = (v: bigint): bigint => (v < 0n ? -v : v);
