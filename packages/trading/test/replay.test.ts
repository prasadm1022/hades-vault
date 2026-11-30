import { describe, expect, it } from "vitest";
import {
  CsvMarketData,
  ReplayError,
  buildScorecard,
  replay,
  toUnits,
  type Bar,
  type Intent,
  type ReplayErrorCode,
  type Strategy,
  type StrategyContext,
} from "../src/index";
import {
  AAPL,
  AAPL_INST,
  LOOSE_RISK,
  WEEK_ROWS,
  aaplData,
  brokerConfig,
  csvOf,
  entry,
} from "./helpers";

const BUY = entry("buy-1", "buy", "10", "90.00");
const SELL = { idempotencyKey: "sell-1", symbol: "AAPL", side: "sell", type: "market", qty: "10" };

/** A strategy that does what a script says on given steps and nothing else. */
const scripted = (id: string, plan: Record<number, Intent[]>): Strategy => ({
  id,
  onBars: (ctx) => plan[ctx.step] ?? [],
});

const fails = async (
  p: Promise<unknown>,
  code: ReplayErrorCode,
  step?: number,
): Promise<ReplayError> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ReplayError);
    expect((e as ReplayError).code).toBe(code);
    if (step !== undefined) expect((e as ReplayError).step).toBe(step);
    return e as ReplayError;
  }
  throw new Error(`expected ReplayError ${code}, the replay finished`);
};

describe("a hand-worked replay", () => {
  // Daily AAPL bars Mon 1 Jan to Fri 5 Jan 2024 (WEEK_ROWS), no fees, no slippage, 100,000.00 USD.
  // Bar closes (the steps) are 2, 3, 4, 5 and 6 January at 00:00Z.
  //   step 2: the strategy has seen Jan 1 and Jan 2 and sends "buy 10". It cannot get the
  //           101.00 it just saw: the order is only eligible for bars that open from now on.
  //   step 3: the Jan 3 bar opens at 102.00, so the buy fills there: 10 x 102.00 = 1,020.00.
  //   step 4: it sends "sell 10"; step 5: the Jan 5 bar opens at 104.00: 10 x 104.00 = 1,040.00.
  // The trade made 1,040.00 - 1,020.00 = 20.00 = 2000 minor units.
  const strategy = () => scripted("round-trip", { 2: [{ order: BUY }], 4: [{ order: SELL }] });
  const run = () => replay({ broker: brokerConfig(), data: aaplData(), strategy: strategy() });

  it("fills at the next open, never at a price already seen", async () => {
    const r = await run();
    expect(r.steps).toBe(5);
    expect(r.from).toBe("2024-01-02T00:00:00.000Z");
    expect(r.to).toBe("2024-01-06T00:00:00.000Z");
    expect(r.fills.map((f) => [f.side, f.qty, f.price, f.ts])).toEqual([
      ["buy", 10n, toUnits("102.00", 2), "2024-01-04T00:00:00.000Z"],
      ["sell", 10n, toUnits("104.00", 2), "2024-01-06T00:00:00.000Z"],
    ]);
    // The close the strategy had seen when it decided was 101.00. It paid 102.00.
    expect(r.fills[0]?.price).not.toBe(toUnits("101.00", 2));
  });

  it("books the trade, marks equity at every close and reconciles", async () => {
    const r = await run();
    expect(r.closedTrades).toHaveLength(1);
    expect(r.closedTrades[0]).toMatchObject({
      symbol: "AAPL",
      direction: "long",
      entryQty: 10n,
      entryValue: 102_000n,
      exitValue: 104_000n,
      grossPnl: 2_000n,
      fees: 0n,
      netPnl: 2_000n,
    });
    // 100,000.00 -> flat until the buy; then 98,980.00 cash + 10 x 103.00 = 100,010.00; ...
    expect(r.equity.map((p) => p.equity)).toEqual([
      10_000_000n,
      10_000_000n,
      10_001_000n,
      10_002_000n,
      10_002_000n,
    ]);
    expect(r.equity.map((p) => p.ts)).toEqual([
      "2024-01-02T00:00:00.000Z",
      "2024-01-03T00:00:00.000Z",
      "2024-01-04T00:00:00.000Z",
      "2024-01-05T00:00:00.000Z",
      "2024-01-06T00:00:00.000Z",
    ]);
    expect(r.initialEquity).toBe(10_000_000n);
    expect(r.account.equity).toBe(10_002_000n);
    expect(r.reconciliation).toEqual({ ok: true, problems: [] });
    expect(r.gateBypasses).toBe(0);
    expect(r.dataQuality.map((q) => q.ok)).toEqual([true]);
  });

  it("exposes when the trade settles, for the learning plane", async () => {
    const r = await run();
    // The sell filled when the Jan 5 bar closed, 6 Jan 00:00Z; the default lag is 24 hours.
    expect(r.closedTrades[0]?.closedAt).toBe("2024-01-06T00:00:00.000Z");
    expect(r.closedTrades[0]?.settledAt).toBe("2024-01-07T00:00:00.000Z");
    const longer = await replay({
      broker: brokerConfig({ settlementLagHours: 48 }),
      data: aaplData(),
      strategy: strategy(),
    });
    expect(longer.closedTrades[0]?.settledAt).toBe("2024-01-08T00:00:00.000Z");
  });

  it("logs what the strategy asked for and what the broker answered", async () => {
    const r = await run();
    expect(r.decisions).toEqual([
      {
        step: 2,
        at: "2024-01-03T00:00:00.000Z",
        kind: "order",
        idempotencyKey: "buy-1",
        result: "accepted",
        orderId: "paper-ord-000001",
      },
      {
        step: 4,
        at: "2024-01-05T00:00:00.000Z",
        kind: "order",
        idempotencyKey: "sell-1",
        result: "accepted",
        orderId: "paper-ord-000002",
      },
    ]);
  });

  it("is deterministic: the same data and strategy give the same digest, byte for byte", async () => {
    const a = await run();
    const b = await run();
    expect(a.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(b.digest).toBe(a.digest);
    const other = await replay({
      broker: brokerConfig(),
      data: aaplData(),
      strategy: scripted("x", { 2: [{ order: BUY }] }),
    });
    expect(other.digest).not.toBe(a.digest);
  });

  it("feeds the scorecard", async () => {
    const r = await run();
    const card = buildScorecard({
      currency: "USD",
      currencyScale: 2,
      initialEquity: r.initialEquity,
      trades: r.closedTrades,
      equity: r.equity,
    });
    expect(card.basis).toBe("marked-equity");
    expect(card.trades).toEqual({ count: 1, wins: 1, losses: 0, breakeven: 0 });
    expect(card.costs.netPnl).toBe("2000");
    expect(card.finalEquity).toBe("10002000");
    expect(card.drawdown.maxMinor).toBe("0");
  });
});

describe("look-ahead is impossible: a strategy that cheats fails", () => {
  const data = aaplData();

  it("sees exactly the bars that had closed, step by step", async () => {
    const seen: [number, number, string | undefined][] = [];
    await replay({
      broker: brokerConfig(),
      data,
      strategy: {
        id: "observer",
        onBars: (ctx) => {
          seen.push([
            ctx.step,
            ctx.data.last("AAPL", 1000).length,
            ctx.data.latest("AAPL")?.closeTs,
          ]);
          expect(ctx.data.asOf).toBe(ctx.now);
          return [];
        },
      },
    });
    expect(seen).toEqual([
      [1, 1, "2024-01-02T00:00:00.000Z"],
      [2, 2, "2024-01-03T00:00:00.000Z"],
      [3, 3, "2024-01-04T00:00:00.000Z"],
      [4, 4, "2024-01-05T00:00:00.000Z"],
      [5, 5, "2024-01-06T00:00:00.000Z"],
    ]);
  });

  it("asking for a later time throws, and the run is not valid", async () => {
    const peeker: Strategy = {
      id: "peeker",
      onBars: (ctx) => {
        ctx.data.barsUntil("AAPL", "2024-01-05T00:00:00Z");
        return [];
      },
    };
    const e = await fails(
      replay({ broker: brokerConfig(), data, strategy: peeker }),
      "LOOK_AHEAD",
      1,
    );
    expect(e.at).toBe("2024-01-02T00:00:00.000Z");
    expect(e.message).toMatch(/replay is at 2024-01-02/);
  });

  it("swallowing the error does not help: the violation was recorded and fails the run", async () => {
    const sneaky: Strategy = {
      id: "sneaky",
      onBars: (ctx) => {
        try {
          ctx.data.barsUntil("AAPL", "2099-01-01");
        } catch {
          // pretend nothing happened
        }
        return [{ order: BUY }];
      },
    };
    await fails(replay({ broker: brokerConfig(), data, strategy: sneaky }), "LOOK_AHEAD", 1);
  });

  it("a delayed peek fails at the step where it happens", async () => {
    const late: Strategy = {
      id: "late",
      onBars: (ctx) => {
        if (ctx.step === 3) ctx.data.barsUntil("AAPL", "2024-01-06T00:00:00Z"); // one step ahead
        return [];
      },
    };
    await fails(replay({ broker: brokerConfig(), data, strategy: late }), "LOOK_AHEAD", 3);
  });

  it("cannot rewrite the history it reads, and the data is unchanged afterwards", async () => {
    const before = data.barsAsOf("AAPL", "2030-01-01").map((b: Bar) => b.close);
    const vandal: Strategy = {
      id: "vandal",
      onBars: (ctx) => {
        const bars = ctx.data.last("AAPL", 5) as Bar[];
        try {
          bars.push({ ...bars[0]! });
        } catch {
          /* frozen */
        }
        try {
          (bars[0] as { close: bigint }).close = 1n;
        } catch {
          /* frozen */
        }
        return [];
      },
    };
    await replay({ broker: brokerConfig(), data, strategy: vandal });
    expect(data.barsAsOf("AAPL", "2030-01-01").map((b: Bar) => b.close)).toEqual(before);
    // Not swallowing the TypeError makes it a strategy error rather than silent corruption.
    await fails(
      replay({
        broker: brokerConfig(),
        data,
        strategy: {
          id: "v2",
          onBars: (ctx) => {
            (ctx.data.last("AAPL", 1) as Bar[]).push({} as Bar);
            return [];
          },
        },
      }),
      "STRATEGY_ERROR",
      1,
    );
  });

  it("has no way to reach ahead through the context", async () => {
    // What the strategy found is recorded outside it: an assertion thrown inside the strategy
    // would itself be reported as a strategy error and could hide a failure here.
    const found: { ctxKeys: string[]; reachable: string[]; viewKeys: string[] } = {
      ctxKeys: [],
      reachable: [],
      viewKeys: [],
    };
    const reach: Strategy = {
      id: "reach",
      onBars: (ctx) => {
        const view = ctx.data as unknown as Record<string, unknown>;
        found.ctxKeys = Object.keys(ctx);
        found.viewKeys = Reflect.ownKeys(ctx.data).map(String);
        for (const name of [
          "next",
          "peek",
          "future",
          "all",
          "provider",
          "closeTimes",
          "quality",
          "barsAsOf",
        ]) {
          if (view[name] !== undefined) found.reachable.push(name);
        }
        (view["peek"] as () => void)(); // not a function
        return [];
      },
    };
    await fails(replay({ broker: brokerConfig(), data, strategy: reach }), "STRATEGY_ERROR", 1);
    expect(found.ctxKeys).toEqual(["now", "step", "data", "account", "position", "openOrders"]);
    expect(found.viewKeys).toEqual([]);
    expect(found.reachable).toEqual([]);
  });

  it("decisions at a time do not depend on anything after that time", async () => {
    // Momentum rule through the legitimate API. Two worlds agree up to the close of Jan 3 and
    // differ afterwards: the decisions made up to then must be identical.
    const momentum: Strategy = {
      id: "momentum",
      onBars: (ctx) => {
        const [a, b] = ctx.data.last("AAPL", 2);
        return a && b && b.close > a.close && ctx.step < 4
          ? [{ order: entry(`m-${ctx.step}`, "buy", "1", "50.00") }]
          : [];
      },
    };
    const world = (tail: readonly string[]) => aaplData([...WEEK_ROWS.slice(0, 3), ...tail]);
    const up = await replay({
      broker: brokerConfig(),
      data: world(WEEK_ROWS.slice(3)),
      strategy: momentum,
    });
    const crash = await replay({
      broker: brokerConfig(),
      data: world([
        "2024-01-04,103.00,103.00,60.00,61.00,1000000",
        "2024-01-05,61.00,62.00,40.00,41.00,1000000",
      ]),
      strategy: momentum,
    });
    const upTo3 = (r: { decisions: readonly { step: number }[] }) =>
      r.decisions.filter((d) => d.step <= 3);
    expect(upTo3(crash)).toEqual(upTo3(up));
    expect(upTo3(up).length).toBeGreaterThan(0);
    expect(crash.digest).not.toBe(up.digest); // the worlds really do differ afterwards
  });
});

describe("strategies are untrusted input", () => {
  const data = aaplData();

  it("a thrown error is a strategy error, with the strategy named and the message bounded", async () => {
    const e = await fails(
      replay({
        broker: brokerConfig(),
        data,
        strategy: {
          id: "boom",
          onBars: () => {
            throw new Error("x".repeat(1000));
          },
        },
      }),
      "STRATEGY_ERROR",
      1,
    );
    expect(e.message).toMatch(/strategy boom failed/);
    expect(e.message.length).toBeLessThan(400);
  });

  it("anything but a list of order or cancel intents is refused", async () => {
    const outputs: unknown[] = [
      "buy",
      42,
      {},
      [null],
      ["buy"],
      [{}],
      [{ order: "x" }],
      [{ order: [] }],
      [{ cancel: "" }],
      [{ cancel: 5 }],
      [{ order: {}, cancel: "a" }],
      [{ order: {}, extra: 1 }],
      Array.from({ length: 101 }, () => ({ cancel: "x" })),
    ];
    for (const out of outputs) {
      await fails(
        replay({
          broker: brokerConfig(),
          data,
          strategy: { id: "junk", onBars: () => out as never },
        }),
        "BAD_INTENT",
        1,
      );
    }
    // Nothing at all is fine.
    for (const none of [undefined, null, []]) {
      const r = await replay({
        broker: brokerConfig(),
        data,
        strategy: { id: "idle", onBars: () => none as never },
      });
      expect(r.decisions).toEqual([]);
    }
  });

  it("an async source, such as a model sidecar, works the same as a sync one", async () => {
    const plan = { 2: [{ order: BUY }], 4: [{ order: SELL }] };
    const asyncSource: Strategy = {
      id: "sidecar",
      onBars: async (ctx: StrategyContext) => {
        await Promise.resolve();
        return plan[ctx.step as 2 | 4] ?? [];
      },
    };
    const a = await replay({ broker: brokerConfig(), data, strategy: asyncSource });
    const b = await replay({ broker: brokerConfig(), data, strategy: scripted("sidecar", plan) });
    expect(a.digest).toBe(b.digest);
    // A rejected promise is a strategy error too.
    await fails(
      replay({
        broker: brokerConfig(),
        data,
        strategy: { id: "down", onBars: () => Promise.reject(new Error("sidecar unreachable")) },
      }),
      "STRATEGY_ERROR",
      1,
    );
  });

  it("the risk gate still decides: an order over the limit is rejected and logged, not filled", async () => {
    const r = await replay({
      broker: brokerConfig({ risk: { ...LOOSE_RISK, maxPositionNotional: "100000" } }), // 1,000.00 USD
      data,
      strategy: scripted("greedy", { 2: [{ order: entry("big", "buy", "100", "90.00") }] }), // ~10,100 USD
    });
    expect(r.decisions).toEqual([
      {
        step: 2,
        at: "2024-01-03T00:00:00.000Z",
        kind: "order",
        idempotencyKey: "big",
        result: "rejected",
        reasons: ["MAX_POSITION_NOTIONAL"],
      },
    ]);
    expect(r.fills).toEqual([]);
    expect(r.gateBypasses).toBe(0);
  });

  it("cancels and repeated keys are answered, not trusted", async () => {
    const r = await replay({
      broker: brokerConfig(),
      data,
      strategy: scripted("tidy", {
        1: [
          {
            order: {
              idempotencyKey: "lim",
              symbol: "AAPL",
              side: "buy",
              type: "limit",
              qty: "5",
              limitPrice: "50.00",
              riskStopPrice: "40.00",
              timeInForce: "gtc",
            },
          },
        ],
        2: [{ cancel: "paper-ord-000001" }, { cancel: "paper-ord-000001" }, { cancel: "nope" }],
        3: [{ order: BUY }, { order: BUY }, { order: { ...BUY, qty: "11" } }],
      }),
    });
    expect(r.decisions.map((d) => [d.step, d.kind, d.result])).toEqual([
      [1, "order", "accepted"],
      [2, "cancel", "cancelled"],
      [2, "cancel", "not-open"],
      [2, "cancel", "unknown"],
      [3, "order", "accepted"],
      [3, "order", "duplicate"],
      [3, "order", "rejected"], // same key, different order
    ]);
    expect(r.decisions[6]?.reasons).toEqual(["IDEMPOTENCY_CONFLICT"]);
  });
});

describe("the data must be fit to replay", () => {
  const gappy = () => aaplData(WEEK_ROWS.filter((r) => !r.startsWith("2024-01-03")));

  it("refuses data with gaps unless told otherwise", async () => {
    const e = await fails(
      replay({ broker: brokerConfig(), data: gappy(), strategy: scripted("s", {}) }),
      "DATA_GAPS",
    );
    expect(e.message).toMatch(/AAPL: 1 missing bars/);
    const ok = await replay({
      broker: brokerConfig(),
      data: gappy(),
      strategy: scripted("s", {}),
      allowDataGaps: true,
    });
    expect(ok.steps).toBe(4);
    expect(ok.dataQuality[0]?.missingDays).toEqual(["2024-01-03"]);
  });

  it("refuses data and broker that disagree about an instrument", async () => {
    const ticks = { ...AAPL, tickSize: "0.05" };
    await fails(
      replay({
        broker: brokerConfig({ instruments: [ticks] }),
        data: aaplData(),
        strategy: scripted("s", {}),
      }),
      "INSTRUMENT_MISMATCH",
    );
    const msft = new CsvMarketData([
      {
        instrument: { symbol: "MSFT", tickSize: "0.01", lotSize: "1", currency: "USD" },
        csv: csvOf([WEEK_ROWS[0]]),
        interval: "1d",
      },
    ]);
    await fails(
      replay({ broker: brokerConfig(), data: msft, strategy: scripted("s", {}) }),
      "INSTRUMENT_MISMATCH",
    );
    expect(AAPL_INST.tickUnits).toBe(1n);
  });

  it("replays a window, and refuses an empty one", async () => {
    const r = await replay({
      broker: brokerConfig(),
      data: aaplData(),
      strategy: scripted("s", {}),
      from: "2024-01-04T00:00:00Z",
      to: "2024-01-05T00:00:00Z",
    });
    expect(r.steps).toBe(2);
    expect(r.from).toBe("2024-01-04T00:00:00.000Z");
    await fails(
      replay({
        broker: brokerConfig(),
        data: aaplData(),
        strategy: scripted("s", {}),
        from: "2030-01-01",
      }),
      "NO_DATA",
    );
    await fails(
      replay({
        broker: brokerConfig(),
        data: aaplData(),
        strategy: scripted("s", {}),
        maxSteps: 3,
      }),
      "TOO_LARGE",
    );
  });

  it("refuses a broken broker config and a strategy that is not one", async () => {
    await fails(
      replay({
        broker: { ...brokerConfig(), seed: undefined as never },
        data: aaplData(),
        strategy: scripted("s", {}),
      }),
      "BAD_CONFIG",
    );
    await fails(
      replay({ broker: brokerConfig(), data: aaplData(), strategy: {} as never }),
      "BAD_CONFIG",
    );
    await fails(
      replay({
        broker: brokerConfig(),
        data: aaplData(),
        strategy: scripted("s", {}),
        maxSteps: 0,
      }),
      "BAD_CONFIG",
    );
  });

  it("steps two symbols together when their bars close at the same moment", async () => {
    const msftSpec = { symbol: "MSFT", tickSize: "0.01", lotSize: "1", currency: "USD" };
    const data = new CsvMarketData([
      { instrument: AAPL, csv: csvOf(WEEK_ROWS), interval: "1d" },
      {
        instrument: msftSpec,
        csv: csvOf(
          WEEK_ROWS.map((r) =>
            r.replace(/,(\d+\.\d\d)/g, (_m, p: string) => `,${(Number(p) * 2).toFixed(2)}`),
          ),
        ),
        interval: "1d",
      },
    ]);
    const seen: number[] = [];
    const r = await replay({
      broker: brokerConfig({ instruments: [AAPL, msftSpec] }),
      data,
      strategy: {
        id: "pair",
        onBars: (ctx) => {
          seen.push(ctx.data.last("AAPL", 9).length + ctx.data.last("MSFT", 9).length);
          return [];
        },
      },
    });
    expect(r.steps).toBe(5);
    expect(seen).toEqual([2, 4, 6, 8, 10]);
  });
});
