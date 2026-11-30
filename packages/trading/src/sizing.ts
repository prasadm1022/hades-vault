// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors.
//
// Provenance: written from scratch for this repository. It implements the standard
// fixed-fractional position-sizing rule (risk a fixed fraction of equity per trade; size =
// risk budget / stop distance, rounded down to whole lots). No third-party source was copied or
// adapted, so there is no ORIGIN.json for this file.

import {
  DecimalError,
  absBig,
  applyBps,
  divRound,
  floorToMultiple,
  minBig,
  pow10,
} from "./decimal";
import { notionalMinor, type ResolvedInstrument } from "./types";

export interface SizingInput {
  readonly instrument: ResolvedInstrument;
  readonly currencyScale: number;
  /** Account equity in minor units. */
  readonly equity: bigint;
  /** Fraction of equity to risk, in bps units (see parseBps), e.g. parseBps(50) for 0.5%. */
  readonly riskBps: bigint;
  /** Planned entry price and the price at which the idea is wrong, in price units. */
  readonly entryPrice: bigint;
  readonly stopPrice: bigint;
  /** Widen the stop distance by this many bps of the entry price to allow for exit slippage. */
  readonly slippageBufferBps?: bigint;
  /** Optional cap on notional in minor units (for example the risk limit's maxPositionNotional). */
  readonly maxNotional?: bigint;
}

export interface SizingResult {
  /** Quantity in quantity units, a multiple of the lot; 0n when nothing fits. */
  readonly qty: bigint;
  /** Side implied by where the stop sits: a stop below entry means buy, above means sell. */
  readonly side: "buy" | "sell";
  /** Money the trade may lose, in minor units. */
  readonly riskBudget: bigint;
  /** Entry-to-stop distance including the buffer, in price units. */
  readonly stopDistance: bigint;
  /** What the sized quantity actually risks if the stop is hit, rounded up. Never above riskBudget. */
  readonly riskAtStop: bigint;
  readonly notional: bigint;
  readonly limitedBy: "risk" | "max-notional" | "none-fits";
}

/**
 * Fixed-fractional sizing. All integer arithmetic: the budget is rounded down, the quantity is
 * rounded down to whole lots, and the reported risk is rounded up, so the result can only err on
 * the side of risking less than the budget.
 */
export function sizePosition(input: SizingInput): SizingResult {
  const { instrument: inst, currencyScale: cs } = input;
  if (input.entryPrice <= 0n || input.stopPrice <= 0n)
    throw new DecimalError("prices must be positive");
  if (input.entryPrice === input.stopPrice) throw new DecimalError("stop must differ from entry");
  const side = input.stopPrice < input.entryPrice ? "buy" : "sell";
  const buffer = applyBps(input.entryPrice, input.slippageBufferBps ?? 0n, "ceil");
  const stopDistance = absBig(input.entryPrice - input.stopPrice) + buffer;
  const riskBudget = input.equity > 0n ? applyBps(input.equity, input.riskBps, "floor") : 0n;

  const scale = pow10(inst.qtyScale + inst.priceScale);
  const perUnitCost = pow10(cs);
  // qty such that qty x distance (in minor units) <= riskBudget.
  let qty = floorToMultiple(
    divRound(riskBudget * scale, stopDistance * perUnitCost, "floor"),
    inst.lotUnits,
  );
  let limitedBy: SizingResult["limitedBy"] = "risk";
  if (input.maxNotional !== undefined) {
    const capQty = floorToMultiple(
      divRound(input.maxNotional * scale, input.entryPrice * perUnitCost, "floor"),
      inst.lotUnits,
    );
    if (capQty < qty) {
      qty = capQty;
      limitedBy = "max-notional";
    }
  }
  if (qty < inst.lotUnits) {
    return {
      qty: 0n,
      side,
      riskBudget,
      stopDistance,
      riskAtStop: 0n,
      notional: 0n,
      limitedBy: "none-fits",
    };
  }
  const riskAtStop = notionalMinor(inst, cs, qty, stopDistance, "ceil");
  // Follows from the floor above; checked so a future edit cannot silently break the guarantee.
  if (riskAtStop > riskBudget) throw new Error("invariant: sized risk exceeds the budget");
  return {
    qty,
    side,
    riskBudget,
    stopDistance,
    riskAtStop,
    notional: notionalMinor(inst, cs, qty, input.entryPrice),
    limitedBy,
  };
}
