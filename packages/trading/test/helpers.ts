import {
  CsvMarketData,
  ManualClock,
  PaperBroker,
  resolveInstrument,
  toUnits,
  type Bar,
  type ClosedTrade,
  type PaperDayFactsInput,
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
export function mkBar(
  ts: string,
  ms: number,
  o: string,
  h: string,
  l: string,
  c: string,
  v = "1000000",
): Bar {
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

/**
 * A closed trade written by hand for scorecard examples: closed at 21:00Z on `day`, with the
 * given net P&L, a flat fee and slippage, and a gross P&L that adds the fee back so that
 * netPnl = grossPnl - fees holds as it does for trades the portfolio produces.
 */
export function mkTrade(
  id: string,
  day: string,
  netPnl: bigint,
  costs: { fees?: bigint; slippageCost?: bigint } = {},
): ClosedTrade {
  const fees = costs.fees ?? 0n;
  const closedAt = `${day}T21:00:00.000Z`;
  return {
    id,
    symbol: "AAPL",
    direction: "long",
    openedAt: `${day}T14:30:00.000Z`,
    closedAt,
    settledAt: new Date(Date.parse(closedAt) + DAY_MS).toISOString(),
    day,
    entryQty: 10n,
    entryValue: 100_000n,
    exitValue: 100_000n + netPnl + fees,
    grossPnl: netPnl + fees,
    fees,
    slippageCost: costs.slippageCost ?? 0n,
    netPnl,
    fillCount: 2,
  };
}

// ---------------------------------------------------------------------------------------------
// Market data and replay fixtures

export const CSV_HEADER = "timestamp,open,high,low,close,volume";

/** CSV text from data rows; the header and a trailing newline are added. */
export const csvOf = (rows: readonly string[]): string => `${[CSV_HEADER, ...rows].join("\n")}\n`;

/**
 * Five daily AAPL bars, Monday 2024-01-01 to Friday 2024-01-05, worked by hand in replay.test.ts:
 * opens 100, 100, 102, 103, 104 and closes 100, 101, 103, 104, 105.
 */
export const WEEK_ROWS = [
  "2024-01-01,100.00,101.00,99.00,100.00,1000000",
  "2024-01-02,100.00,102.00,99.50,101.00,1000000",
  "2024-01-03,102.00,104.00,101.00,103.00,1000000",
  "2024-01-04,103.00,105.00,102.00,104.00,1000000",
  "2024-01-05,104.00,106.00,103.00,105.00,1000000",
] as const;

/** A CSV market data provider for AAPL daily bars; `extra` adds series options such as holidays. */
export function aaplData(rows: readonly string[] = WEEK_ROWS, extra: Record<string, unknown> = {}) {
  return new CsvMarketData([{ instrument: AAPL, csv: csvOf(rows), interval: "1d", ...extra }]);
}

/** A paper broker config on the zero-cost, loose-risk settings used by the hand examples. */
export const brokerConfig = (over: Partial<PaperBrokerConfig> = {}): PaperBrokerConfig => ({
  currency: "USD",
  currencyScale: 2,
  initialCash: "10000000", // 100,000.00 USD
  instruments: [AAPL],
  risk: LOOSE_RISK,
  costs: FREE,
  seed: 1,
  ...over,
});

/** Facts for one clean paper session day; `over` breaks exactly the rule a test is about. */
export const facts = (day: string, over: Partial<PaperDayFactsInput> = {}): PaperDayFactsInput => ({
  day,
  steps: 390,
  dataGaps: 0,
  riskGateBypasses: 0,
  killEvents: 0,
  reconciled: true,
  ...over,
});
