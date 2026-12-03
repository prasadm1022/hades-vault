/**
 * The paper-trading desk for Gates P4 and P5: deterministic daily bars, a fixed rule, the paper
 * broker's replay, a scorecard, and the facts a paper clock counts clean days from.
 *
 * Everything here is paper. The broker's mode is the literal type "paper", there is no live broker
 * to pass in, and nothing in this file places an order anywhere but in the simulator. The bars are
 * made up (a seeded walk), so the scorecard says nothing about any strategy or market.
 */
import {
  CsvMarketData,
  buildScorecard,
  daysFromReplay,
  replay,
  type PaperBrokerConfig,
  type PaperDayFactsInput,
  type ReplayResult,
  type Scorecard,
  type Strategy,
} from "@hades/trading";

const DAY_MS = 86_400_000;
export const SYMBOL = { symbol: "ACME", tickSize: "0.01", lotSize: "1", currency: "USD" } as const;

export const addDays = (day: string, n: number): string =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + n * DAY_MS).toISOString().slice(0, 10);
const weekday = (day: string): boolean => {
  const d = new Date(`${day}T00:00:00.000Z`).getUTCDay();
  return d !== 0 && d !== 6;
};
const price = (cents: number): string =>
  `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;

export interface DeskOptions {
  /** First calendar day (YYYY-MM-DD) and how many calendar days the feed covers. */
  from: string;
  calendarDays: number;
  /** Weekdays the feed skips: the replay sees a gap and the day is not clean. */
  missing?: readonly string[];
}

/** Daily bars from a seeded walk (a 31-bit LCG in bigint, so it is the same everywhere). */
function bars(o: DeskOptions): { csv: string; sessions: string[] } {
  const skip = new Set(o.missing ?? []);
  let close = 10_000;
  let seed = 20_261_109n;
  const rows = ["timestamp,open,high,low,close,volume"];
  const sessions: string[] = [];
  for (let i = 0; i < o.calendarDays; i++) {
    const day = addDays(o.from, i);
    if (!weekday(day)) continue;
    seed = (seed * 1_103_515_245n + 12_345n) % 2_147_483_648n;
    const move = Number((seed >> 8n) % 7n) - 3; // -3..3 steps of 0.50
    const open = close;
    close = Math.max(5_000, open + move * 50);
    sessions.push(day);
    if (skip.has(day)) continue;
    const high = Math.max(open, close) + 50;
    const low = Math.min(open, close) - 50;
    rows.push(`${day},${price(open)},${price(high)},${price(low)},${price(close)},1000000`);
  }
  return { csv: `${rows.join("\n")}\n`, sessions };
}

/** Buy 10 on every third step with a declared stop, sell on the next third. A rule, not a model. */
const strategy: Strategy = {
  id: "gate-desk-rule",
  onBars: (ctx) => {
    const base = { symbol: SYMBOL.symbol, type: "market", qty: "10" };
    if (ctx.step % 3 === 1) {
      return [
        {
          order: {
            ...base,
            idempotencyKey: `buy-${ctx.step}`,
            side: "buy",
            riskStopPrice: "50.00",
          },
        },
      ];
    }
    if (ctx.step % 3 === 0) {
      return [{ order: { ...base, idempotencyKey: `sell-${ctx.step}`, side: "sell" } }];
    }
    return [];
  },
};

export const BROKER: PaperBrokerConfig = {
  currency: "USD",
  currencyScale: 2,
  initialCash: "10000000", // 100,000.00 USD
  instruments: [SYMBOL],
  // Limits with teeth: a position over 20,000.00, over 50,000.00 gross, more than 10 orders a
  // day, or a loss at the declared stop over 1% of equity is refused by the risk gate.
  risk: {
    maxPositionNotional: "2000000",
    maxGrossExposure: "5000000",
    maxLossPerDay: "500000",
    maxOrdersPerDay: 10,
    maxRiskPerTradeBps: 100,
  },
  costs: { slippageBps: 2, feeBps: 1, maxParticipationBps: 10_000 },
  seed: 7,
};

export interface DeskResult {
  /** Weekdays in the feed's range, whether or not a bar arrived. */
  sessions: string[];
  /** One fact record per session day, as `daysFromReplay` reads them from the run. */
  days: PaperDayFactsInput[];
  run: ReplayResult;
  scorecard: Scorecard;
}

export async function runDesk(o: DeskOptions): Promise<DeskResult> {
  const { csv, sessions } = bars(o);
  const data = new CsvMarketData([{ instrument: SYMBOL, csv, interval: "1d" }]);
  const run = await replay({
    broker: BROKER,
    data,
    strategy,
    // A skipped weekday is a gap. The replay refuses a gap unless told it may continue, and the
    // clean-day rules then count that day as a failed session.
    allowDataGaps: (o.missing?.length ?? 0) > 0,
  });
  const scorecard = buildScorecard({
    currency: "USD",
    currencyScale: 2,
    initialEquity: run.initialEquity,
    trades: run.closedTrades,
    equity: run.equity,
  });
  return { sessions, days: [...daysFromReplay(run)], run, scorecard };
}
