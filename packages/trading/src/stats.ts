// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors. Written from scratch for this repository.

import { DecimalError, divRound, formatUnits, pow10 } from "./decimal";

/**
 * Exact statistics helpers. Ratios, means and standard deviations are bigint fixed-point numbers
 * with FP_PLACES decimals, and the square root is an integer square root, so a scorecard is the
 * same on every platform and no float is involved anywhere in it.
 */

export const FP_PLACES = 18;
/** 1.0 in fixed point. */
export const FP = pow10(FP_PLACES);

/** Floor of the square root of a non-negative bigint (Newton's method on integers). */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new DecimalError("isqrt: negative input");
  if (n < 2n) return n;
  // Start above the root: 2^ceil(bits/2) >= sqrt(n), then iterate down to the fixed point.
  let x = 1n << BigInt((n.toString(2).length + 1) >> 1);
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** num / den as fixed point, rounded half away from zero. den must be positive. */
export const ratioFp = (num: bigint, den: bigint): bigint => divRound(num * FP, den, "half-away");

/** Square root of a fixed-point value, as fixed point. */
export const sqrtFp = (x: bigint): bigint => isqrt(x * FP);

/** A fixed-point value as a decimal string with exactly `places` decimals, rounded half away. */
export function fpString(x: bigint, places: number): string {
  if (!Number.isInteger(places) || places < 0 || places > FP_PLACES) {
    throw new DecimalError(`fpString: places must be 0 to ${FP_PLACES}`);
  }
  return formatUnits(divRound(x, pow10(FP_PLACES - places), "half-away"), places);
}

/** num / den as a decimal string with `places` decimals, or null when den is not positive. */
export function ratioString(num: bigint, den: bigint, places: number): string | null {
  if (den <= 0n) return null;
  return formatUnits(divRound(num * pow10(places), den, "half-away"), places);
}

/** Mean of fixed-point values, or undefined for an empty list. Rounded half away from zero. */
export function meanFp(xs: readonly bigint[]): bigint | undefined {
  if (xs.length === 0) return undefined;
  let s = 0n;
  for (const x of xs) s += x;
  return divRound(s, BigInt(xs.length), "half-away");
}

/**
 * Sample standard deviation (n - 1 in the denominator) of fixed-point values, as fixed point.
 * Undefined below two values.
 */
export function sampleStdevFp(xs: readonly bigint[]): bigint | undefined {
  if (xs.length < 2) return undefined;
  const m = meanFp(xs) as bigint;
  let ss = 0n;
  for (const x of xs) ss += (x - m) * (x - m); // fixed point squared: FP^2 scale
  const variance = divRound(ss, BigInt(xs.length - 1), "half-away"); // still FP^2 scale
  return isqrt(variance); // sqrt of FP^2 scale is FP scale
}
