// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors. Written from scratch for this repository.

import { z } from "zod";
import type { ClockPort } from "@hades/schemas";
import { CurrencyCode, Id, canonicalJson, sha256Hex } from "@hades/schemas";
import { absBig, minBig, parseMinorUnits, toUnits } from "./decimal";
import { feeFor, matchOrder, parseCostModel, CostModelInput, type CostModel } from "./fills";
import { digest } from "./format";
import {
  Portfolio,
  reconcile,
  type PortfolioSnapshot,
  type PositionSnapshot,
  type Reconciliation,
} from "./portfolio";
import { Rng } from "./prng";
import {
  RiskGate,
  RiskLimitsInput,
  parseRiskLimits,
  type GateOrder,
  type RiskCode,
  type RiskContext,
  type RiskLimits,
  type RiskViolation,
} from "./risk";
import {
  InstrumentSpec,
  MinorUnits,
  OrderRequest,
  assertBarSane,
  notionalMinor,
  resolveInstrument,
  utcDay,
  type Bar,
  type ClosedTrade,
  type Fill,
  type Order,
  type ResolvedInstrument,
} from "./types";

export type RejectCode =
  | RiskCode
  | "INVALID_ORDER"
  | "UNKNOWN_SYMBOL"
  | "INVALID_LOT"
  | "INVALID_TICK"
  | "CURRENCY_MISMATCH"
  | "IDEMPOTENCY_CONFLICT";

export interface Rejection {
  readonly code: RejectCode;
  readonly message: string;
  readonly limit?: string;
  readonly observed?: string;
}

export type SubmitResult =
  | { readonly status: "accepted"; readonly order: Order }
  | { readonly status: "duplicate"; readonly order: Order }
  | { readonly status: "rejected"; readonly reasons: readonly Rejection[] };

export type CancelResult =
  | { readonly status: "cancelled"; readonly order: Order }
  | { readonly status: "not-open"; readonly order: Order }
  | { readonly status: "unknown" };

export interface AccountSnapshot extends PortfolioSnapshot {
  readonly currency: string;
  readonly currencyScale: number;
  readonly day: string | undefined;
  readonly halted: boolean;
  readonly killed: boolean;
}

/**
 * The only broker interface in this package. `mode` is the literal "paper", so nothing that
 * implements a live broker can be assigned to it and the type system says so. There is no
 * network, no credential and no live implementation anywhere in this repository.
 */
export interface Broker {
  readonly mode: "paper";
  submit(request: unknown): SubmitResult;
  cancel(orderId: string): CancelResult;
  getOrder(orderId: string): Order | undefined;
  openOrders(symbol?: string): readonly Order[];
  position(symbol: string): PositionSnapshot;
  account(): AccountSnapshot;
}

export type BrokerEventType =
  | "order-accepted"
  | "order-rejected"
  | "order-cancelled"
  | "order-expired"
  | "fill"
  | "day-start"
  | "daily-loss-halt"
  | "kill"
  | "resume";

export interface BrokerEvent {
  readonly seq: number;
  readonly ts: string;
  readonly day: string | undefined;
  readonly type: BrokerEventType;
  readonly orderId?: string;
  readonly detail: string;
}

export const PaperBrokerConfig = z.strictObject({
  accountId: Id.default("paper"),
  currency: CurrencyCode,
  /** Decimal places of one major unit of the account currency (USD 2, JPY 0). */
  currencyScale: z.int().min(0).max(18),
  /** Starting cash as a decimal string of integer minor units. */
  initialCash: MinorUnits,
  instruments: z.array(InstrumentSpec).min(1).max(1_000),
  risk: RiskLimitsInput,
  costs: CostModelInput.optional(),
  /** Short selling is off unless asked for. Margin, borrow and locate costs are not modelled. */
  allowShort: z.boolean().default(false),
  /** Required: a desk with no seed is not reproducible. */
  seed: z.union([z.int(), z.string().min(1).max(256)]),
  /** Closed trades settle this many hours after they close (a fixed lag, not an exchange calendar). */
  settlementLagHours: z
    .int()
    .min(0)
    .max(24 * 30)
    .default(24),
});
export type PaperBrokerConfig = z.input<typeof PaperBrokerConfig>;

export interface PaperBrokerDeps {
  /** Source of `submittedAt`. In a replay this is the replay clock. Never the wall clock. */
  readonly clock: ClockPort;
  /** Session day of a bar's open time. Defaults to the UTC date. */
  readonly dayOf?: (ts: string) => string;
}

interface MutableOrder {
  id: string;
  idempotencyKey: string;
  symbol: string;
  side: Order["side"];
  type: Order["type"];
  timeInForce: Order["timeInForce"];
  qty: bigint;
  filledQty: bigint;
  limitPrice?: bigint;
  stopPrice?: bigint;
  riskStopPrice?: bigint;
  triggered: boolean;
  status: Order["status"];
  submittedAt: string;
  eligibleFromMs: number;
  updatedAt: string;
  day: string;
  /** Session day of the first bar that could fill a day order; the order dies when it changes. */
  validDay: string | undefined;
  note?: string;
  gateStamp: string;
  reduceOnly: boolean;
  statusReason?: string;
}

const isOpen = (o: { status: Order["status"] }): boolean =>
  o.status === "open" || o.status === "partially-filled";

const reject = (code: RejectCode, message: string): SubmitResult => ({
  status: "rejected",
  reasons: [{ code, message }],
});

/**
 * Deterministic paper broker. Orders go through the risk gate and sit in a book; bars are fed in
 * with processBars, which expires, triggers, fills and marks. Same config, seed and bars give the
 * same fills, byte for byte. Orders submitted at the close of a bar can only match later bars.
 */
export class PaperBroker implements Broker {
  readonly mode = "paper" as const;
  readonly currency: string;
  readonly currencyScale: number;
  readonly limits: RiskLimits;
  readonly costs: CostModel;
  readonly allowShort: boolean;
  readonly accountId: string;
  readonly #clock: ClockPort;
  readonly #dayOf: (ts: string) => string;
  readonly #gate: RiskGate;
  readonly #portfolio: Portfolio;
  readonly #inst = new Map<string, ResolvedInstrument>();
  readonly #rng: Rng;
  readonly #orders = new Map<string, MutableOrder>();
  readonly #keys = new Map<string, { hash: string; orderId: string }>();
  readonly #fills: Fill[] = [];
  readonly #events: BrokerEvent[] = [];
  #orderSeq = 0;
  #fillSeq = 0;
  #eventSeq = 0;
  #day: string | undefined;
  #lastCloseMs = -Infinity;
  #killed = false;

  constructor(config: unknown, deps: PaperBrokerDeps) {
    const c = PaperBrokerConfig.parse(config);
    this.accountId = c.accountId;
    this.currency = c.currency;
    this.currencyScale = c.currencyScale;
    this.allowShort = c.allowShort;
    this.limits = parseRiskLimits(c.risk);
    this.costs = parseCostModel(c.costs ?? {});
    this.#clock = deps.clock;
    this.#dayOf = deps.dayOf ?? utcDay;
    this.#rng = new Rng(c.seed);
    this.#gate = new RiskGate(this.limits, `${c.accountId}-gate`);
    for (const spec of c.instruments) {
      const inst = resolveInstrument(spec);
      if (inst.currency !== c.currency) {
        throw new RangeError(
          `instrument ${inst.symbol} is quoted in ${inst.currency}, account is ${c.currency}`,
        );
      }
      if (this.#inst.has(inst.symbol)) throw new RangeError(`duplicate instrument ${inst.symbol}`);
      this.#inst.set(inst.symbol, inst);
    }
    this.#portfolio = new Portfolio({
      initialCash: parseMinorUnits(c.initialCash),
      currencyScale: c.currencyScale,
      instruments: this.#inst,
      settlementLagMs: c.settlementLagHours * 3_600_000,
      idPrefix: c.accountId,
    });
  }

  get instruments(): ReadonlyMap<string, ResolvedInstrument> {
    return this.#inst;
  }

  get killed(): boolean {
    return this.#killed;
  }

  // -------------------------------------------------------------------------------------------
  // Orders
  // -------------------------------------------------------------------------------------------

  submit(request: unknown): SubmitResult {
    const parsed = OrderRequest.safeParse(request);
    if (!parsed.success) {
      const msg = parsed.error.issues
        .map((i) => `${i.path.join(".") || "order"}: ${i.message}`)
        .join("; ");
      return this.#rejected("INVALID_ORDER", msg.slice(0, 400));
    }
    const r = parsed.data;
    const hash = sha256Hex(canonicalJson(r));
    const prior = this.#keys.get(r.idempotencyKey);
    if (prior) {
      return prior.hash === hash
        ? {
            status: "duplicate",
            order: this.#view(this.#orders.get(prior.orderId) as MutableOrder),
          }
        : this.#rejected(
            "IDEMPOTENCY_CONFLICT",
            "idempotencyKey was already used for a different order",
          );
    }
    const inst = this.#inst.get(r.symbol);
    if (!inst) return this.#rejected("UNKNOWN_SYMBOL", `unknown instrument ${r.symbol}`);

    let qty: bigint;
    let limitPrice: bigint | undefined;
    let stopPrice: bigint | undefined;
    let riskStopPrice: bigint | undefined;
    try {
      qty = toUnits(r.qty, inst.qtyScale, "qty");
      limitPrice =
        r.limitPrice === undefined
          ? undefined
          : toUnits(r.limitPrice, inst.priceScale, "limitPrice");
      stopPrice =
        r.stopPrice === undefined ? undefined : toUnits(r.stopPrice, inst.priceScale, "stopPrice");
      riskStopPrice =
        r.riskStopPrice === undefined
          ? undefined
          : toUnits(r.riskStopPrice, inst.priceScale, "riskStopPrice");
    } catch (e) {
      return this.#rejected("INVALID_ORDER", (e as Error).message);
    }
    if (qty <= 0n || qty % inst.lotUnits !== 0n) {
      return this.#rejected(
        "INVALID_LOT",
        `qty must be a positive multiple of the lot size ${inst.lotSize}`,
      );
    }
    for (const [name, p] of [
      ["limitPrice", limitPrice],
      ["stopPrice", stopPrice],
      ["riskStopPrice", riskStopPrice],
    ] as const) {
      if (p !== undefined && (p <= 0n || p % inst.tickUnits !== 0n)) {
        return this.#rejected(
          "INVALID_TICK",
          `${name} must be a positive multiple of the tick size ${inst.tickSize}`,
        );
      }
    }

    const gateOrder: GateOrder = {
      symbol: r.symbol,
      side: r.side,
      type: r.type,
      qty,
      ...(limitPrice !== undefined ? { limitPrice } : {}),
      ...(stopPrice !== undefined ? { stopPrice } : {}),
      ...(riskStopPrice !== undefined ? { riskStopPrice } : {}),
    };
    const nowIso = this.#clock.now().toISOString();
    const day = this.#day ?? this.#dayOf(nowIso);
    if (this.#day === undefined) this.#gate.beginDay(day, this.#portfolio.equity());
    const decision = this.#gate.check(gateOrder, this.#context(inst));
    if (!decision.approved) {
      const reasons: Rejection[] = decision.violations.map((v: RiskViolation) => ({ ...v }));
      this.#event(
        "order-rejected",
        `${r.symbol} ${r.side} ${r.qty}: ${reasons.map((x) => x.code).join(",")}`,
        undefined,
        nowIso,
      );
      return { status: "rejected", reasons };
    }

    this.#orderSeq += 1;
    const o: MutableOrder = {
      id: `${this.accountId}-ord-${String(this.#orderSeq).padStart(6, "0")}`,
      idempotencyKey: r.idempotencyKey,
      symbol: r.symbol,
      side: r.side,
      type: r.type,
      timeInForce: r.timeInForce,
      qty,
      filledQty: 0n,
      ...(limitPrice !== undefined ? { limitPrice } : {}),
      ...(stopPrice !== undefined ? { stopPrice } : {}),
      ...(riskStopPrice !== undefined ? { riskStopPrice } : {}),
      triggered: false,
      status: "open",
      submittedAt: nowIso,
      eligibleFromMs: Date.parse(nowIso),
      updatedAt: nowIso,
      day,
      validDay: undefined,
      ...(r.note !== undefined ? { note: r.note } : {}),
      gateStamp: decision.stamp,
      reduceOnly: decision.reduceOnly,
    };
    this.#gate.commit(decision.stamp);
    this.#orders.set(o.id, o);
    this.#keys.set(r.idempotencyKey, { hash, orderId: o.id });
    this.#event(
      "order-accepted",
      `${o.symbol} ${o.side} ${r.qty} ${o.type}${o.reduceOnly ? " reduce-only" : ""}`,
      o.id,
      nowIso,
    );
    return { status: "accepted", order: this.#view(o) };
  }

  cancel(orderId: string): CancelResult {
    const o = this.#orders.get(orderId);
    if (!o) return { status: "unknown" };
    if (!isOpen(o)) return { status: "not-open", order: this.#view(o) };
    this.#end(o, "cancelled", "cancelled by caller", this.#clock.now().toISOString());
    return { status: "cancelled", order: this.#view(o) };
  }

  getOrder(orderId: string): Order | undefined {
    const o = this.#orders.get(orderId);
    return o ? this.#view(o) : undefined;
  }

  orders(): readonly Order[] {
    return [...this.#orders.values()].map((o) => this.#view(o));
  }

  openOrders(symbol?: string): readonly Order[] {
    return [...this.#orders.values()]
      .filter((o) => isOpen(o) && (symbol === undefined || o.symbol === symbol))
      .map((o) => this.#view(o));
  }

  /** Stop all trading now: cancel every open order and refuse new ones until resume(). */
  kill(reason: string): void {
    const ts = this.#clock.now().toISOString();
    this.#killed = true;
    for (const o of this.#orders.values())
      if (isOpen(o)) this.#end(o, "cancelled", "kill switch", ts);
    this.#event("kill", reason.slice(0, 200), undefined, ts);
  }

  /** Lift a kill. `by` names the person who decided to; it is recorded, not authenticated here. */
  resume(by: string): void {
    if (typeof by !== "string" || by.trim().length === 0)
      throw new RangeError("resume needs the name of who resumed");
    this.#killed = false;
    this.#event(
      "resume",
      `resumed by ${by.slice(0, 100)}`,
      undefined,
      this.#clock.now().toISOString(),
    );
  }

  // -------------------------------------------------------------------------------------------
  // Market data in
  // -------------------------------------------------------------------------------------------

  /**
   * Feed the bars that closed at one moment (one per symbol at most). Order of work: roll the
   * session day, expire day orders, match open orders against the bars, mark to the closes, then
   * test the daily loss limit. Returns the fills this call produced.
   */
  processBars(items: readonly { readonly symbol: string; readonly bar: Bar }[]): readonly Fill[] {
    if (items.length === 0) return [];
    const sorted = [...items].sort((a, b) =>
      a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0,
    );
    const seen = new Set<string>();
    let closeMs = -Infinity;
    let latestOpen = "";
    for (const { symbol, bar } of sorted) {
      if (!this.#inst.has(symbol)) throw new RangeError(`bar for unknown instrument ${symbol}`);
      if (seen.has(symbol)) throw new RangeError(`two bars for ${symbol} in one step`);
      seen.add(symbol);
      assertBarSane(bar, symbol);
      closeMs = Math.max(closeMs, Date.parse(bar.closeTs));
      if (bar.ts > latestOpen) latestOpen = bar.ts;
    }
    if (closeMs < this.#lastCloseMs) throw new RangeError("bars must arrive in time order");
    this.#lastCloseMs = closeMs;
    const day = this.#dayOf(latestOpen);
    const stampTs = new Date(closeMs).toISOString();
    if (day !== this.#day) {
      this.#day = day;
      this.#gate.beginDay(day, this.#portfolio.equity());
      this.#event("day-start", `session day ${day}`, undefined, stampTs);
    }

    const produced: Fill[] = [];
    for (const { symbol, bar } of sorted) {
      const inst = this.#inst.get(symbol) as ResolvedInstrument;
      for (const o of this.#orders.values()) {
        if (o.symbol !== symbol || !isOpen(o)) continue;
        if (o.timeInForce === "day") {
          if (o.validDay === undefined && Date.parse(bar.ts) >= o.eligibleFromMs) o.validDay = day;
          else if (o.validDay !== undefined && o.validDay !== day) {
            this.#end(o, "expired", "day order expired", stampTs);
            continue;
          }
        }
        let remaining = o.qty - o.filledQty;
        if (o.reduceOnly) {
          const pos = this.#portfolio.qty(symbol);
          const reducible = o.side === "sell" ? (pos > 0n ? pos : 0n) : pos < 0n ? -pos : 0n;
          if (reducible === 0n) {
            this.#end(o, "cancelled", "reduce-only order has nothing left to reduce", stampTs);
            continue;
          }
          remaining = minBig(remaining, reducible);
        }
        const res = matchOrder(
          {
            side: o.side,
            type: o.type,
            remaining,
            ...(o.limitPrice !== undefined ? { limitPrice: o.limitPrice } : {}),
            ...(o.stopPrice !== undefined ? { stopPrice: o.stopPrice } : {}),
            triggered: o.triggered,
            eligibleFromMs: o.eligibleFromMs,
          },
          bar,
          {
            instrument: inst,
            currencyScale: this.currencyScale,
            model: this.costs,
            rng: this.#rng,
          },
        );
        o.triggered = res.triggered;
        if (res.fill) {
          this.#fillSeq += 1;
          const f: Fill = Object.freeze({
            id: `${this.accountId}-fil-${String(this.#fillSeq).padStart(6, "0")}`,
            orderId: o.id,
            symbol,
            side: o.side,
            qty: res.fill.qty,
            price: res.fill.price,
            refPrice: res.fill.refPrice,
            notional: res.fill.notional,
            fee: res.fill.fee,
            slippageCost: res.fill.slippageCost,
            ts: bar.closeTs,
            barTs: bar.ts,
            day,
          });
          this.#portfolio.applyFill(f);
          this.#fills.push(f);
          produced.push(f);
          o.filledQty += f.qty;
          o.updatedAt = bar.closeTs;
          o.status = o.filledQty === o.qty ? "filled" : "partially-filled";
          this.#event("fill", `${symbol} ${f.side} ${f.qty} @ ${f.price}`, o.id, bar.closeTs);
        }
        // Immediate-or-cancel gets exactly one look at one bar.
        if (o.timeInForce === "ioc" && isOpen(o) && res.reason !== "not-yet-eligible") {
          this.#end(o, "cancelled", "immediate-or-cancel remainder", bar.closeTs);
        }
      }
    }
    for (const { symbol, bar } of sorted) this.#portfolio.mark(symbol, bar.close);

    if (this.#gate.observeEquity(this.#portfolio.equity())) {
      this.#event(
        "daily-loss-halt",
        this.#gate.state.haltReason ?? "daily loss limit",
        undefined,
        stampTs,
      );
      // A halt stops new risk: resting entries go; resting exits stay so a position can still be left.
      for (const o of this.#orders.values()) {
        if (isOpen(o) && !o.reduceOnly) this.#end(o, "cancelled", "daily loss halt", stampTs);
      }
    }
    return produced;
  }

  // -------------------------------------------------------------------------------------------
  // Books
  // -------------------------------------------------------------------------------------------

  position(symbol: string): PositionSnapshot {
    return this.#portfolio.position(symbol);
  }

  account(): AccountSnapshot {
    const g = this.#gate.state;
    return Object.freeze({
      ...this.#portfolio.snapshot(),
      currency: this.currency,
      currencyScale: this.currencyScale,
      day: this.#day,
      halted: g.halted,
      killed: this.#killed,
    });
  }

  get riskState(): RiskGate["state"] {
    return this.#gate.state;
  }

  get initialCash(): bigint {
    return this.#portfolio.initialCash;
  }

  fills(): readonly Fill[] {
    return this.#fills;
  }

  closedTrades(): readonly ClosedTrade[] {
    return this.#portfolio.closedTrades;
  }

  events(): readonly BrokerEvent[] {
    return this.#events;
  }

  /** Independent recomputation of cash, fees, quantities and the equity identity from the fills. */
  reconcile(): Reconciliation {
    return reconcile(this.#portfolio, this.#fills);
  }

  /**
   * Orders that reached the book without a receipt from this broker's risk gate. The only path
   * into the book checks the gate, so this is 0 unless the book was tampered with; clean-day
   * accounting reads it so that a bypass could never go unnoticed.
   */
  gateBypasses(): number {
    let n = 0;
    for (const o of this.#orders.values()) if (!this.#gate.issued(o.gateStamp)) n += 1;
    return n;
  }

  /** Hash of everything the books contain; two identical runs have the same digest. */
  stateDigest(): string {
    return digest({
      account: this.account(),
      orders: this.orders(),
      fills: this.#fills,
      trades: this.closedTrades(),
      events: this.#events,
    });
  }

  // -------------------------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------------------------

  #rejected(code: RejectCode, message: string): SubmitResult {
    this.#event(
      "order-rejected",
      `${code}: ${message}`.slice(0, 300),
      undefined,
      this.#clock.now().toISOString(),
    );
    return reject(code, message);
  }

  #event(type: BrokerEventType, detail: string, orderId: string | undefined, ts: string): void {
    this.#eventSeq += 1;
    this.#events.push(
      Object.freeze({
        seq: this.#eventSeq,
        ts,
        day: this.#day,
        type,
        ...(orderId ? { orderId } : {}),
        detail,
      }),
    );
  }

  #end(o: MutableOrder, status: "cancelled" | "expired", why: string, ts: string): void {
    o.status = status;
    o.statusReason = why;
    o.updatedAt = ts;
    this.#event(status === "cancelled" ? "order-cancelled" : "order-expired", why, o.id, ts);
  }

  #view(o: MutableOrder): Order {
    const { eligibleFromMs: _e, validDay: _v, ...rest } = o;
    return Object.freeze({ ...rest });
  }

  /** Pessimistic fee estimate used for cash reservation and the gate. */
  #estimateFee(inst: ResolvedInstrument, qty: bigint, price: bigint): bigint {
    const notional = notionalMinor(inst, this.currencyScale, qty, price, "ceil");
    return feeFor(
      { instrument: inst, currencyScale: this.currencyScale, model: this.costs, rng: this.#rng },
      qty,
      notional,
    );
  }

  #reference(
    o: { type: Order["type"]; limitPrice?: bigint; stopPrice?: bigint },
    symbol: string,
  ): bigint | undefined {
    return o.type === "limit"
      ? o.limitPrice
      : o.type === "stop"
        ? o.stopPrice
        : this.#portfolio.markOf(symbol);
  }

  #context(inst: ResolvedInstrument): RiskContext {
    let reserved = 0n;
    const pendingBuy = new Map<string, bigint>();
    const pendingSell = new Map<string, bigint>();
    for (const o of this.#orders.values()) {
      if (!isOpen(o)) continue;
      const left = o.qty - o.filledQty;
      const m = o.side === "buy" ? pendingBuy : pendingSell;
      m.set(o.symbol, (m.get(o.symbol) ?? 0n) + left);
      if (o.side === "buy") {
        const ref = this.#reference(o, o.symbol);
        const oi = this.#inst.get(o.symbol) as ResolvedInstrument;
        if (ref !== undefined) {
          reserved +=
            notionalMinor(oi, this.currencyScale, left, ref, "ceil") +
            this.#estimateFee(oi, left, ref);
        }
      }
    }
    let others = 0n;
    for (const [s, i] of this.#inst) {
      if (s === inst.symbol) continue;
      const mark = this.#portfolio.markOf(s);
      if (mark === undefined) continue;
      const pos = this.#portfolio.qty(s);
      const worst = (a: bigint, b: bigint) => (absBig(a) > absBig(b) ? absBig(a) : absBig(b));
      const q = worst(pos + (pendingBuy.get(s) ?? 0n), pos - (pendingSell.get(s) ?? 0n));
      others += notionalMinor(i, this.currencyScale, q, mark, "ceil");
    }
    return {
      instrument: inst,
      currencyScale: this.currencyScale,
      equity: this.#portfolio.equity(),
      cashAvailable: this.#portfolio.cash - reserved,
      killed: this.#killed,
      allowShort: this.allowShort,
      position: this.#portfolio.qty(inst.symbol),
      pendingBuyQty: pendingBuy.get(inst.symbol) ?? 0n,
      pendingSellQty: pendingSell.get(inst.symbol) ?? 0n,
      markPrice: this.#portfolio.markOf(inst.symbol),
      worstCaseOthers: others,
      estimateFee: (qty, price) => this.#estimateFee(inst, qty, price),
    };
  }
}
