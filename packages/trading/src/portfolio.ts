// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors. Written from scratch for this repository.

import { absBig, divRound, minBig, pow10 } from "./decimal";
import { notionalMinor, type ClosedTrade, type Fill, type ResolvedInstrument } from "./types";

/**
 * Accounting, all in bigint minor units:
 *
 *   cash        = initialCash + sum(sell notional - buy notional) - fees
 *   equity      = cash + sum(signed market value at the last mark)
 *   equity - initialCash = realized + unrealized - fees          (checked by reconcile())
 *
 * `costBasis` is the signed net cost of the open quantity: positive for a long (cash paid),
 * negative for a short (cash received). Reducing a position removes cost in proportion to the
 * quantity closed, rounded half away from zero; closing the last unit removes exactly what is left,
 * so a round trip never drifts by a rounding remainder. Realized P&L is before fees; fees are
 * tracked separately and netted in `netPnl`.
 */

interface MutablePosition {
  qty: bigint;
  costBasis: bigint;
  realizedPnl: bigint;
  fees: bigint;
}

interface OpenTrade {
  direction: "long" | "short";
  openedAt: string;
  entryQty: bigint;
  entryValue: bigint;
  exitValue: bigint;
  grossPnl: bigint;
  fees: bigint;
  slippageCost: bigint;
  fillCount: number;
}

export interface PositionSnapshot {
  readonly symbol: string;
  /** Signed quantity in quantity units: positive long, negative short. */
  readonly qty: bigint;
  readonly costBasis: bigint;
  readonly mark: bigint | undefined;
  readonly marketValue: bigint;
  readonly unrealizedPnl: bigint;
  readonly realizedPnl: bigint;
  readonly fees: bigint;
  /** Average entry price in price units, rounded half away from zero. Display only. */
  readonly avgCost: bigint | undefined;
}

export interface PortfolioSnapshot {
  readonly cash: bigint;
  readonly equity: bigint;
  readonly realizedPnl: bigint;
  readonly unrealizedPnl: bigint;
  readonly fees: bigint;
  readonly slippageCost: bigint;
  readonly grossExposure: bigint;
  readonly positions: readonly PositionSnapshot[];
}

export interface PortfolioOptions {
  readonly initialCash: bigint;
  readonly currencyScale: number;
  readonly instruments: ReadonlyMap<string, ResolvedInstrument>;
  /** Trades settle this long after they close. Simplified: a fixed lag, not an exchange calendar. */
  readonly settlementLagMs: number;
  readonly idPrefix?: string;
}

export class Portfolio {
  readonly initialCash: bigint;
  readonly currencyScale: number;
  readonly #inst: ReadonlyMap<string, ResolvedInstrument>;
  readonly #lagMs: number;
  readonly #prefix: string;
  #cash: bigint;
  #fees = 0n;
  #slippage = 0n;
  #realized = 0n;
  #tradeSeq = 0;
  readonly #pos = new Map<string, MutablePosition>();
  readonly #marks = new Map<string, bigint>();
  readonly #open = new Map<string, OpenTrade>();
  readonly #closed: ClosedTrade[] = [];

  constructor(opts: PortfolioOptions) {
    if (opts.initialCash < 0n) throw new RangeError("initialCash must not be negative");
    this.initialCash = opts.initialCash;
    this.currencyScale = opts.currencyScale;
    this.#inst = opts.instruments;
    this.#lagMs = opts.settlementLagMs;
    this.#prefix = opts.idPrefix ?? "paper";
    this.#cash = opts.initialCash;
  }

  get cash(): bigint {
    return this.#cash;
  }

  get closedTrades(): readonly ClosedTrade[] {
    return this.#closed;
  }

  instrument(symbol: string): ResolvedInstrument {
    const inst = this.#inst.get(symbol);
    if (!inst) throw new RangeError(`unknown instrument ${symbol}`);
    return inst;
  }

  qty(symbol: string): bigint {
    return this.#pos.get(symbol)?.qty ?? 0n;
  }

  markOf(symbol: string): bigint | undefined {
    return this.#marks.get(symbol);
  }

  mark(symbol: string, price: bigint): void {
    this.instrument(symbol);
    if (price <= 0n) throw new RangeError("mark price must be positive");
    this.#marks.set(symbol, price);
  }

  /** Signed market value of one symbol at its last mark (negative for a short). */
  marketValue(symbol: string): bigint {
    const p = this.#pos.get(symbol);
    const mark = this.#marks.get(symbol);
    if (!p || p.qty === 0n || mark === undefined) return 0n;
    const v = notionalMinor(this.instrument(symbol), this.currencyScale, absBig(p.qty), mark);
    return p.qty < 0n ? -v : v;
  }

  equity(): bigint {
    let eq = this.#cash;
    for (const s of this.#pos.keys()) eq += this.marketValue(s);
    return eq;
  }

  grossExposure(): bigint {
    let g = 0n;
    for (const s of this.#pos.keys()) g += absBig(this.marketValue(s));
    return g;
  }

  /** Apply one fill. Fills must arrive in order; the broker is the only caller in normal use. */
  applyFill(f: Fill): void {
    const inst = this.instrument(f.symbol);
    const buy = f.side === "buy";
    const signed = buy ? f.qty : -f.qty;
    const pos = this.#pos.get(f.symbol) ?? { qty: 0n, costBasis: 0n, realizedPnl: 0n, fees: 0n };
    this.#pos.set(f.symbol, pos);
    this.#cash += (buy ? -f.notional : f.notional) - f.fee;
    this.#fees += f.fee;
    this.#slippage += f.slippageCost;
    pos.fees += f.fee;
    if (!this.#marks.has(f.symbol)) this.#marks.set(f.symbol, f.price);

    const q0 = pos.qty;
    const adding = q0 === 0n || q0 > 0n === signed > 0n;
    if (adding) {
      const trade = this.#open.get(f.symbol) ?? this.#begin(f.symbol, buy ? "long" : "short", f.ts);
      pos.qty += signed;
      pos.costBasis += buy ? f.notional : -f.notional;
      trade.entryQty += f.qty;
      trade.entryValue += f.notional;
      trade.fees += f.fee;
      trade.slippageCost += f.slippageCost;
      trade.fillCount += 1;
      return;
    }

    // Reducing, possibly through zero. Split the fill into the closing and the opening part; the
    // opening part gets the rounding remainder so the two parts always add up to the fill.
    const abs0 = absBig(q0);
    const closeQty = minBig(f.qty, abs0);
    const openQty = f.qty - closeQty;
    const closeNotional =
      openQty === 0n ? f.notional : notionalMinor(inst, this.currencyScale, closeQty, f.price);
    const share = (x: bigint): bigint =>
      openQty === 0n ? x : divRound(x * closeQty, f.qty, "half-away");
    const closeFee = share(f.fee);
    const closeSlip = share(f.slippageCost);
    const costRemoved =
      closeQty === abs0 ? pos.costBasis : divRound(pos.costBasis * closeQty, abs0, "half-away");
    const direction = q0 > 0n ? 1n : -1n;
    const realized = direction * closeNotional - costRemoved;

    pos.realizedPnl += realized;
    this.#realized += realized;
    pos.costBasis -= costRemoved;
    pos.qty = q0 + (signed > 0n ? closeQty : -closeQty);

    const trade = this.#open.get(f.symbol);
    if (!trade) throw new Error(`invariant: position in ${f.symbol} without an open trade`);
    trade.exitValue += closeNotional;
    trade.grossPnl += realized;
    trade.fees += closeFee;
    trade.slippageCost += closeSlip;
    trade.fillCount += 1;
    if (pos.qty === 0n) {
      this.#close(f.symbol, trade, f);
      if (openQty > 0n) {
        const next = this.#begin(f.symbol, buy ? "long" : "short", f.ts);
        pos.qty = signed > 0n ? openQty : -openQty;
        pos.costBasis = buy ? f.notional - closeNotional : -(f.notional - closeNotional);
        next.entryQty = openQty;
        next.entryValue = f.notional - closeNotional;
        next.fees = f.fee - closeFee;
        next.slippageCost = f.slippageCost - closeSlip;
        next.fillCount = 1;
      }
    }
  }

  #begin(symbol: string, direction: "long" | "short", ts: string): OpenTrade {
    const t: OpenTrade = {
      direction,
      openedAt: ts,
      entryQty: 0n,
      entryValue: 0n,
      exitValue: 0n,
      grossPnl: 0n,
      fees: 0n,
      slippageCost: 0n,
      fillCount: 0,
    };
    this.#open.set(symbol, t);
    return t;
  }

  #close(symbol: string, t: OpenTrade, last: Fill): void {
    this.#open.delete(symbol);
    this.#tradeSeq += 1;
    this.#closed.push(
      Object.freeze({
        id: `${this.#prefix}-trd-${String(this.#tradeSeq).padStart(6, "0")}`,
        symbol,
        direction: t.direction,
        openedAt: t.openedAt,
        closedAt: last.ts,
        settledAt: new Date(Date.parse(last.ts) + this.#lagMs).toISOString(),
        day: last.day,
        entryQty: t.entryQty,
        entryValue: t.entryValue,
        exitValue: t.exitValue,
        grossPnl: t.grossPnl,
        fees: t.fees,
        slippageCost: t.slippageCost,
        netPnl: t.grossPnl - t.fees,
        fillCount: t.fillCount,
      }),
    );
  }

  position(symbol: string): PositionSnapshot {
    const inst = this.instrument(symbol);
    const p = this.#pos.get(symbol) ?? { qty: 0n, costBasis: 0n, realizedPnl: 0n, fees: 0n };
    const mark = this.#marks.get(symbol);
    const marketValue = this.marketValue(symbol);
    const avgCost =
      p.qty === 0n
        ? undefined
        : divRound(
            absBig(p.costBasis) * pow10(inst.qtyScale + inst.priceScale),
            absBig(p.qty) * pow10(this.currencyScale),
            "half-away",
          );
    return Object.freeze({
      symbol,
      qty: p.qty,
      costBasis: p.costBasis,
      mark,
      marketValue,
      unrealizedPnl: marketValue - p.costBasis,
      realizedPnl: p.realizedPnl,
      fees: p.fees,
      avgCost,
    });
  }

  snapshot(): PortfolioSnapshot {
    const symbols = [...this.#pos.keys()].sort();
    const positions = symbols.map((s) => this.position(s));
    return Object.freeze({
      cash: this.#cash,
      equity: this.equity(),
      realizedPnl: this.#realized,
      unrealizedPnl: positions.reduce((a, p) => a + p.unrealizedPnl, 0n),
      fees: this.#fees,
      slippageCost: this.#slippage,
      grossExposure: this.grossExposure(),
      positions: Object.freeze(positions.filter((p) => p.qty !== 0n)),
    });
  }
}

export interface Reconciliation {
  readonly ok: boolean;
  readonly problems: readonly string[];
}

/**
 * Independent check of the live books against the fill ledger. It recomputes cash and quantities
 * straight from the fills (no shared code with applyFill) and tests the equity identity, so a
 * balance that was edited, or an update that was skipped, shows up as a named mismatch.
 */
export function reconcile(
  p: Portfolio,
  fills: readonly Fill[],
  initialCash: bigint = p.initialCash,
): Reconciliation {
  const problems: string[] = [];
  let cash = initialCash;
  let fees = 0n;
  const qty = new Map<string, bigint>();
  for (const f of fills) {
    cash += (f.side === "buy" ? -f.notional : f.notional) - f.fee;
    fees += f.fee;
    qty.set(f.symbol, (qty.get(f.symbol) ?? 0n) + (f.side === "buy" ? f.qty : -f.qty));
  }
  const snap = p.snapshot();
  // A position the books hold but no fill explains is a mismatch too, not something to skip.
  for (const pos of snap.positions) if (!qty.has(pos.symbol)) qty.set(pos.symbol, 0n);
  if (cash !== snap.cash) problems.push(`cash ${snap.cash} != ledger ${cash}`);
  if (fees !== snap.fees) problems.push(`fees ${snap.fees} != ledger ${fees}`);
  for (const [s, q] of qty) {
    if (q !== p.qty(s)) problems.push(`${s} quantity ${p.qty(s)} != ledger ${q}`);
  }
  const identity = snap.realizedPnl + snap.unrealizedPnl - snap.fees;
  if (snap.equity - initialCash !== identity) {
    problems.push(
      `equity change ${snap.equity - initialCash} != realized+unrealized-fees ${identity}`,
    );
  }
  return { ok: problems.length === 0, problems };
}
