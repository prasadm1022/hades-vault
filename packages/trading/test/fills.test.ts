import { describe, expect, it } from "vitest";
import { dayBar, entry, makeBroker, FREE } from "./helpers";

// Prices are bigint in cents (AAPL tick 0.01) and money in minor units (cents), so 10010n is 100.10.

describe("market order fills", () => {
  it("fills at the next open with slippage and fees, to the cent (hand example)", () => {
    // Buy 10 at an open of 100.00 with 10 bps slippage, 5 bps + 0.01/unit fees.
    //   price    = 100.00 x 1.001 = 100.10                    -> 10010
    //   notional = 10 x 100.10 = 1001.00                      -> 100100 minor
    //   fee      = ceil(100100 x 0.0005) + 10 x 0.01 USD
    //            = ceil(50.05) + 10 = 51 + 10                 -> 61 minor
    const { broker, clock } = makeBroker({
      costs: { ...FREE, slippageBps: 10, feeBps: 5, feePerUnit: "0.01" },
    });
    const r = broker.submit(entry("k1", "buy", "10", "90.00"));
    expect(r.status).toBe("accepted");
    clock.set("2024-01-03T00:00:00.000Z");
    const [fill] = broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-03", "100.00", "101.00", "99.00", "100.50") },
    ]);
    expect(fill).toMatchObject({
      qty: 10n,
      price: 10010n,
      refPrice: 10000n,
      notional: 100100n,
      fee: 61n,
      slippageCost: 100n, // 100.10 - 100.00 on 10 units = 1.00
    });
    const acct = broker.account();
    expect(acct.cash).toBe(10_000_000n - 100_100n - 61n);
    // Marked at the close 100.50: market value 1005.00, unrealized = 1005.00 - 1001.00 = 4.00.
    expect(acct.positions[0]).toMatchObject({
      qty: 10n,
      costBasis: 100100n,
      marketValue: 100500n,
      unrealizedPnl: 400n,
    });
    expect(acct.equity).toBe(10_000_000n - 61n + 400n);
    expect(broker.reconcile()).toEqual({ ok: true, problems: [] });
  });

  it("rounds sell prices down and buy prices up to the tick, against the trader", () => {
    // 3 bps on 100.00 is 0.03 exactly; on 33.33 it is 0.009999 -> buys round up to 33.34, sells down to 33.32.
    const { broker, clock } = makeBroker({ costs: { ...FREE, slippageBps: 3 } });
    broker.submit(entry("b", "buy", "1", "10.00"));
    clock.set("2024-01-03T00:00:00.000Z");
    const [buy] = broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-03", "33.33", "34.00", "33.00", "33.33") },
    ]);
    expect(buy?.price).toBe(3334n);
    broker.submit({ idempotencyKey: "s", symbol: "AAPL", side: "sell", type: "market", qty: "1" });
    clock.set("2024-01-04T00:00:00.000Z");
    const [sell] = broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-04", "33.33", "34.00", "33.00", "33.33") },
    ]);
    expect(sell?.price).toBe(3332n);
  });

  it("an order placed at a bar's close cannot fill in that bar", () => {
    const { broker, clock } = makeBroker();
    clock.set("2024-01-03T00:00:00.000Z"); // the 2024-01-02 bar has just closed
    broker.submit(entry("k", "buy", "5", "50.00"));
    // Feeding the already-closed 2024-01-02 bar must not fill an order placed after it.
    const none = broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-02", "100.00", "101.00", "99.00", "100.00") },
    ]);
    expect(none).toHaveLength(0);
    expect(broker.openOrders()).toHaveLength(1);
  });
});

describe("partial fills and the volume cap", () => {
  it("takes at most the participation cap of each bar, in whole lots, until done", () => {
    // Volume 1,000 and a 10% cap: 100 units per bar. A 250-unit order needs three bars: 100, 100, 50.
    const { broker, clock } = makeBroker({ costs: { ...FREE, maxParticipationBps: 1000 } });
    broker.submit(entry("k", "buy", "250", "50.00", { timeInForce: "gtc" }));
    const filled: bigint[] = [];
    for (const d of ["2024-01-02", "2024-01-03", "2024-01-04"]) {
      clock.set(`${d}T00:00:00.000Z`);
      const fills = broker.processBars([
        { symbol: "AAPL", bar: dayBar(d, "100.00", "101.00", "99.00", "100.00", "1000") },
      ]);
      filled.push(...fills.map((f) => f.qty));
    }
    expect(filled).toEqual([100n, 100n, 50n]);
    const o = broker.orders()[0];
    expect(o?.status).toBe("filled");
    expect(o?.filledQty).toBe(250n);
  });

  it("a zero-volume bar fills nothing and a cap below one lot fills nothing", () => {
    const { broker, clock } = makeBroker({ costs: { ...FREE, maxParticipationBps: 1000 } });
    broker.submit(entry("k", "buy", "5", "50.00", { timeInForce: "gtc" }));
    clock.set("2024-01-02T00:00:00.000Z");
    expect(
      broker.processBars([
        { symbol: "AAPL", bar: dayBar("2024-01-02", "100.00", "101.00", "99.00", "100.00", "0") },
      ]),
    ).toHaveLength(0);
    expect(
      broker.processBars([
        { symbol: "AAPL", bar: dayBar("2024-01-03", "100.00", "101.00", "99.00", "100.00", "9") },
      ]),
    ).toHaveLength(0); // 10% of 9 rounds down to 0 lots
    expect(broker.openOrders()).toHaveLength(1);
  });

  it("impact slippage grows with participation (hand example)", () => {
    // 20 bps impact at 100% participation; this fill takes 10% of the bar, so adds 2 bps.
    const { broker } = makeBroker({
      costs: { ...FREE, impactBps: 20, maxParticipationBps: 10_000 },
    });
    broker.submit(entry("k", "buy", "100", "50.00"));
    const [f] = broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-02", "100.00", "101.00", "99.00", "100.00", "1000") },
    ]);
    // 100.00 x (1 + 0.0002) = 100.02
    expect(f?.price).toBe(10002n);
  });
});

describe("stops and gaps", () => {
  const openLong = () => {
    const ctx = makeBroker({ costs: { ...FREE, slippageBps: 10 } });
    ctx.broker.submit(entry("buy", "buy", "100", "90.00"));
    ctx.broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-02", "100.00", "101.00", "99.00", "100.00") },
    ]);
    return ctx;
  };

  it("a stop that is hit inside the bar fills at the stop, plus slippage", () => {
    const { broker, clock } = openLong();
    clock.set("2024-01-03T00:00:00.000Z");
    broker.submit({
      idempotencyKey: "stop",
      symbol: "AAPL",
      side: "sell",
      type: "stop",
      qty: "100",
      stopPrice: "98.00",
    });
    clock.set("2024-01-04T00:00:00.000Z");
    // Opens above the stop at 99.00 and trades down through 98.00.
    const [f] = broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-04", "99.00", "99.50", "97.50", "97.80") },
    ]);
    expect(f).toMatchObject({ refPrice: 9800n, price: 9790n }); // 98.00 x 0.999 = 97.902 -> 97.90
  });

  it("gap through a stop fills at the open, not at the stop (hand example)", () => {
    const { broker, clock } = openLong();
    // Long 100 bought at 100.10 (slipped). Protective sell stop at 98.00.
    clock.set("2024-01-03T00:00:00.000Z");
    broker.submit({
      idempotencyKey: "stop",
      symbol: "AAPL",
      side: "sell",
      type: "stop",
      qty: "100",
      stopPrice: "98.00",
    });
    clock.set("2024-01-04T00:00:00.000Z");
    // The market gaps down: opens at 95.00, far below the stop.
    const [f] = broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-04", "95.00", "95.50", "94.00", "94.50") },
    ]);
    // Reference is the open, 95.00; 10 bps slippage gives 94.905, rounded down to 94.90. Not 98.00.
    expect(f).toMatchObject({ refPrice: 9500n, price: 9490n, qty: 100n });
    expect(broker.position("AAPL").qty).toBe(0n);
    // Realized = (94.90 - 100.10) x 100 = -520.00, before fees (none here).
    const trade = broker.closedTrades()[0];
    expect(trade?.grossPnl).toBe(-52_000n);
    expect(trade?.netPnl).toBe(-52_000n);
  });

  it("a triggered stop that only part-fills keeps filling at later opens", () => {
    const { broker, clock } = makeBroker({ costs: { ...FREE, maxParticipationBps: 1000 } });
    broker.submit(entry("buy", "buy", "100", "90.00"));
    broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-02", "100.00", "101.00", "99.00", "100.00", "10000") },
    ]);
    clock.set("2024-01-03T00:00:00.000Z");
    broker.submit({
      idempotencyKey: "stop",
      symbol: "AAPL",
      side: "sell",
      type: "stop",
      qty: "100",
      stopPrice: "98.00",
      timeInForce: "gtc",
    });
    // 10% of 600 = 60 per bar: the stop triggers on day 1 and fills 60, then 40 at the next open.
    const a = broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-03", "99.00", "99.50", "97.00", "97.50", "600") },
    ]);
    expect(a.map((f) => [f.qty, f.price])).toEqual([[60n, 9800n]]);
    const b = broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-04", "97.00", "98.50", "96.00", "97.00", "600") },
    ]);
    expect(b.map((f) => [f.qty, f.price])).toEqual([[40n, 9700n]]); // the stop already triggered: market behaviour, at the open
  });

  it("a buy stop gaps up the same way", () => {
    const { broker, clock } = makeBroker();
    broker.submit({
      idempotencyKey: "bs",
      symbol: "AAPL",
      side: "buy",
      type: "stop",
      qty: "10",
      stopPrice: "105.00",
      riskStopPrice: "100.00",
    });
    clock.set("2024-01-03T00:00:00.000Z");
    const [f] = broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-03", "110.00", "111.00", "109.00", "110.50") },
    ]);
    expect(f?.price).toBe(11000n);
  });
});

describe("limit orders", () => {
  it("trade-through policy needs the bar to trade strictly through the limit", () => {
    const { broker } = makeBroker();
    broker.submit({
      idempotencyKey: "l",
      symbol: "AAPL",
      side: "buy",
      type: "limit",
      qty: "10",
      limitPrice: "99.00",
      riskStopPrice: "90.00",
      timeInForce: "gtc",
    });
    // Low touches 99.00 exactly: no fill by default.
    expect(
      broker.processBars([
        { symbol: "AAPL", bar: dayBar("2024-01-02", "100.00", "101.00", "99.00", "100.00") },
      ]),
    ).toHaveLength(0);
    const [f] = broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-03", "100.00", "101.00", "98.99", "100.00") },
    ]);
    expect(f?.price).toBe(9900n);
  });

  it("touch policy fills when the limit is reached", () => {
    const { broker } = makeBroker({ costs: { ...FREE, limitFillPolicy: "touch" } });
    broker.submit({
      idempotencyKey: "l",
      symbol: "AAPL",
      side: "buy",
      type: "limit",
      qty: "10",
      limitPrice: "99.00",
      riskStopPrice: "90.00",
    });
    const [f] = broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-02", "100.00", "101.00", "99.00", "100.00") },
    ]);
    expect(f?.price).toBe(9900n);
  });

  it("a limit that the bar opens through fills at the better open price, never worse than the limit", () => {
    const { broker } = makeBroker({ costs: { ...FREE, slippageBps: 50 } });
    broker.submit({
      idempotencyKey: "l",
      symbol: "AAPL",
      side: "buy",
      type: "limit",
      qty: "10",
      limitPrice: "99.00",
      riskStopPrice: "90.00",
    });
    const [f] = broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-02", "97.00", "98.00", "96.00", "97.50") },
    ]);
    expect(f?.price).toBe(9700n); // improvement over 99.00, and no slippage on a limit
  });

  it("a sell limit never receives less than its limit", () => {
    const { broker, clock } = makeBroker();
    broker.submit(entry("b", "buy", "10", "50.00"));
    broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-02", "100.00", "101.00", "99.00", "100.00") },
    ]);
    clock.set("2024-01-03T00:00:00.000Z");
    broker.submit({
      idempotencyKey: "s",
      symbol: "AAPL",
      side: "sell",
      type: "limit",
      qty: "10",
      limitPrice: "103.00",
    });
    const [f] = broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-03", "102.00", "104.00", "101.50", "103.50") },
    ]);
    expect(f?.price).toBe(10300n);
  });
});

describe("time in force", () => {
  it("day orders expire when the session day changes; gtc orders do not", () => {
    const { broker, clock } = makeBroker();
    broker.submit({
      idempotencyKey: "d",
      symbol: "AAPL",
      side: "buy",
      type: "limit",
      qty: "1",
      limitPrice: "50.00",
      riskStopPrice: "40.00",
    });
    broker.submit({
      idempotencyKey: "g",
      symbol: "AAPL",
      side: "buy",
      type: "limit",
      qty: "1",
      limitPrice: "50.00",
      riskStopPrice: "40.00",
      timeInForce: "gtc",
    });
    broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-02", "100.00", "101.00", "99.00", "100.00") },
    ]);
    clock.set("2024-01-03T00:00:00.000Z");
    broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-03", "100.00", "101.00", "99.00", "100.00") },
    ]);
    const [d, g] = broker.orders();
    expect(d?.status).toBe("expired");
    expect(g?.status).toBe("open");
  });

  it("immediate-or-cancel gets one look and the remainder is cancelled", () => {
    const { broker } = makeBroker({ costs: { ...FREE, maxParticipationBps: 1000 } });
    broker.submit(entry("k", "buy", "250", "50.00", { timeInForce: "ioc" }));
    const fills = broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-02", "100.00", "101.00", "99.00", "100.00", "1000") },
    ]);
    expect(fills.map((f) => f.qty)).toEqual([100n]);
    expect(broker.orders()[0]).toMatchObject({ status: "cancelled", filledQty: 100n });
  });
});
