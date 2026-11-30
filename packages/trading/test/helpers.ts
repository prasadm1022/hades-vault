import {
  ManualClock,
  PaperBroker,
  resolveInstrument,
  toUnits,
  type Bar,
  type PaperBrokerConfig,
} from "../src/index";

export const DAY_MS = 86_400_000;

export const AAPL = { symbol: "AAPL", tickSize: "0.01", lotSize: "1", currency: "USD" } as const;
export const AAPL_INST = resolveInstrument(AAPL);

/** Zero-cost model: hand examples switch exactly the costs they are about to test on. */
export const FREE = { slippageBps: 0, feeBps: 0, maxParticipationBps: 10_000 } as const;

export const LOOSE_RISK = {
  maxPositionNotional: "100000000000",
  maxGrossExposure: "100000000000",
  maxLossPerDay: "100000000000",
  maxOrdersPerDay: 1000,
  maxRiskPerTradeBps: 10_000,
} as const;

const iso = (ms: number): string => new Date(ms).toISOString();

/** A daily AAPL bar from decimal strings. `day` is a date such as "2024-01-02". */
export function dayBar(
  day: string,
  o: string,
  h: string,
  l: string,
  c: string,
  v = "1000000",
): Bar {
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  const p = (s: string) => toUnits(s, AAPL_INST.priceScale);
  return {
    ts: iso(ms),
    closeTs: iso(ms + DAY_MS),
    open: p(o),
    high: p(h),
    low: p(l),
    close: p(c),
    volume: toUnits(v, AAPL_INST.qtyScale),
  };
}

/** Any-interval AAPL bar: `ts` is the open time, `ms` the bar length. */
export function mkBar(ts: string, ms: number, o: string, h: string, l: string, c: string, v = "1000000"): Bar {
  const p = (s: string) => toUnits(s, AAPL_INST.priceScale);
  return {
    ts: iso(Date.parse(ts)),
    closeTs: iso(Date.parse(ts) + ms),
    open: p(o),
    high: p(h),
    low: p(l),
    close: p(c),
    volume: toUnits(v, AAPL_INST.qtyScale),
  };
}

/**
 * A broker whose clock starts at 2024-01-02T00:00Z, just after a primer bar for 2024-01-01 that
 * gives the instrument a known price (a market order with no known price is rejected, by design).
 */
export function makeBroker(
  over: Partial<PaperBrokerConfig> = {},
  start = "2024-01-02T00:00:00.000Z",
) {
  const clock = new ManualClock(start);
  const broker = new PaperBroker(
    {
      currency: "USD",
      currencyScale: 2,
      initialCash: "10000000", // 100,000.00 USD
      instruments: [AAPL],
      risk: LOOSE_RISK,
      costs: FREE,
      seed: 1,
      ...over,
    },
    { clock },
  );
  broker.processBars([
    { symbol: "AAPL", bar: dayBar("2024-01-01", "100.00", "100.00", "100.00", "100.00") },
  ]);
  return { broker, clock };
}

/** Submit a market entry with a wide declared stop so the per-trade risk check passes. */
export function entry(
  key: string,
  side: "buy" | "sell",
  qty: string,
  riskStopPrice: string,
  extra: Record<string, unknown> = {},
) {
  return {
    idempotencyKey: key,
    symbol: "AAPL",
    side,
    type: "market",
    qty,
    riskStopPrice,
    ...extra,
  };
}
