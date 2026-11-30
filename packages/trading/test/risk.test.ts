import { describe, expect, it } from "vitest";
import { intersectLimits, parseRiskLimits, type Rejection } from "../src/index";
import { LOOSE_RISK, dayBar, entry, makeBroker, mkBar, FREE } from "./helpers";

const codes = (r: { status: string; reasons?: readonly Rejection[] }): string[] =>
  r.status === "rejected" ? (r.reasons ?? []).map((x) => x.code) : [];

describe("risk limits parsing", () => {
  it("has no defaults: a missing limit is an error, not an unlimited desk", () => {
    const { maxLossPerDay: _drop, ...partial } = LOOSE_RISK;
    expect(() => parseRiskLimits(partial)).toThrow();
    expect(() => parseRiskLimits({ ...LOOSE_RISK, maxLossPerDay: "0" })).toThrow(/positive/);
    expect(() => parseRiskLimits({ ...LOOSE_RISK, surprise: 1 })).toThrow();
    expect(() => parseRiskLimits({ ...LOOSE_RISK, maxPositionNotional: "12.5" })).toThrow();
  });

  it("intersection can only narrow", () => {
    const a = parseRiskLimits({ ...LOOSE_RISK, maxPositionNotional: "500", maxOrdersPerDay: 10 });
    const b = parseRiskLimits({ ...LOOSE_RISK, maxPositionNotional: "900", maxOrdersPerDay: 3 });
    const both = intersectLimits(a, b);
    expect(both.maxPositionNotional).toBe(500n);
    expect(both.maxOrdersPerDay).toBe(3);
    expect(intersectLimits(b, a)).toEqual(both);
  });
});

describe("risk gate rejections carry a reason", () => {
  it("rejects an order over the position notional limit", () => {
    // Limit 5,000.00 (500000 minor). 60 x 100.00 = 6,000.00.
    const { broker } = makeBroker({ risk: { ...LOOSE_RISK, maxPositionNotional: "500000" } });
    const r = broker.submit(entry("k", "buy", "60", "90.00"));
    expect(codes(r)).toEqual(["MAX_POSITION_NOTIONAL"]);
    if (r.status === "rejected") {
      expect(r.reasons[0]).toMatchObject({ limit: "500000", observed: "600000" });
      expect(r.reasons[0]?.message).toMatch(/notional limit/);
    }
    expect(broker.submit(entry("k2", "buy", "50", "90.00")).status).toBe("accepted");
  });

  it("counts open orders toward the worst-case position", () => {
    const { broker } = makeBroker({ risk: { ...LOOSE_RISK, maxPositionNotional: "500000" } });
    expect(broker.submit(entry("a", "buy", "30", "90.00")).status).toBe("accepted");
    // 30 pending + 30 more = 60 x 100.00 = 6,000.00 > 5,000.00 even though nothing has filled yet.
    expect(codes(broker.submit(entry("b", "buy", "30", "90.00")))).toContain(
      "MAX_POSITION_NOTIONAL",
    );
  });

  it("rejects an order over the gross exposure limit, counting other symbols' open orders", () => {
    const { broker } = makeBroker({
      instruments: [
        { symbol: "AAPL", tickSize: "0.01", lotSize: "1", currency: "USD" },
        { symbol: "MSFT", tickSize: "0.01", lotSize: "1", currency: "USD" },
      ],
      risk: { ...LOOSE_RISK, maxGrossExposure: "1500000" }, // 15,000.00
    });
    broker.processBars([
      { symbol: "MSFT", bar: dayBar("2024-01-01", "100.00", "100.00", "100.00", "100.00") },
    ]);
    expect(broker.submit(entry("a", "buy", "100", "90.00")).status).toBe("accepted"); // 10,000.00 pending
    const over = broker.submit({ ...entry("m", "buy", "60", "90.00"), symbol: "MSFT" }); // + 6,000.00
    expect(codes(over)).toEqual(["MAX_GROSS_EXPOSURE"]);
    if (over.status === "rejected")
      expect(over.reasons[0]).toMatchObject({ limit: "1500000", observed: "1600000" });
    expect(broker.submit({ ...entry("m2", "buy", "40", "90.00"), symbol: "MSFT" }).status).toBe(
      "accepted",
    );
  });

  it("an order for a symbol with no known price is rejected, because exposure cannot be checked", () => {
    const { broker } = makeBroker({
      instruments: [
        { symbol: "AAPL", tickSize: "0.01", lotSize: "1", currency: "USD" },
        { symbol: "MSFT", tickSize: "0.01", lotSize: "1", currency: "USD" },
      ],
    });
    expect(codes(broker.submit({ ...entry("m", "buy", "1", "90.00"), symbol: "MSFT" }))).toEqual([
      "NO_REFERENCE_PRICE",
    ]);
  });

  it("rejects an order over the per-trade risk limit, measured at the declared stop", () => {
    // Equity 100,000.00; 50 bps allows 500.00 of loss at the stop. 100 shares x 6.00 stop distance = 600.00.
    const { broker } = makeBroker({ risk: { ...LOOSE_RISK, maxRiskPerTradeBps: 50 } });
    const r = broker.submit(entry("k", "buy", "100", "94.00"));
    expect(codes(r)).toEqual(["MAX_RISK_PER_TRADE"]);
    if (r.status === "rejected")
      expect(r.reasons[0]).toMatchObject({ limit: "50000", observed: "60000" });
    expect(broker.submit(entry("ok", "buy", "100", "95.00")).status).toBe("accepted"); // exactly 500.00
  });

  it("rejects an entry without a declared stop, and a stop on the wrong side", () => {
    const { broker } = makeBroker();
    expect(
      codes(
        broker.submit({
          idempotencyKey: "n",
          symbol: "AAPL",
          side: "buy",
          type: "market",
          qty: "1",
        }),
      ),
    ).toEqual(["MISSING_RISK_STOP"]);
    expect(codes(broker.submit(entry("w", "buy", "1", "105.00")))).toEqual(["INVALID_RISK_STOP"]);
    expect(codes(broker.submit(entry("w2", "sell", "1", "95.00", {})))).toContain(
      "SHORT_NOT_ALLOWED",
    );
  });

  it("rejects when cash would not cover the buy, counting cash already reserved by open orders", () => {
    // 5,000.00 of cash: 40 x 100.00 fits; a second 40 does not.
    const { broker } = makeBroker({ initialCash: "500000" });
    expect(broker.submit(entry("a", "buy", "40", "90.00")).status).toBe("accepted");
    const r = broker.submit(entry("b", "buy", "40", "90.00"));
    expect(codes(r)).toEqual(["INSUFFICIENT_CASH"]);
  });

  it("limits orders per session day, never blocks one that only reduces a position, and resets next day", () => {
    const { broker, clock } = makeBroker({ risk: { ...LOOSE_RISK, maxOrdersPerDay: 2 } });
    expect(broker.submit(entry("e1", "buy", "10", "90.00", { timeInForce: "gtc" })).status).toBe(
      "accepted",
    );
    broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-02", "100.00", "101.00", "99.00", "100.00") },
    ]);
    clock.set("2024-01-03T00:00:00.000Z"); // a new session day began: the count restarted
    expect(broker.submit(entry("e2", "buy", "1", "90.00")).status).toBe("accepted");
    expect(broker.submit(entry("e3", "buy", "1", "90.00")).status).toBe("accepted");
    const r = broker.submit(entry("e4", "buy", "1", "90.00"));
    expect(codes(r)).toEqual(["MAX_ORDERS_PER_DAY"]);
    if (r.status === "rejected") expect(r.reasons[0]).toMatchObject({ limit: "2", observed: "2" });
    // Selling the 10 held only reduces risk, so the order cap does not apply.
    expect(
      broker.submit({
        idempotencyKey: "x",
        symbol: "AAPL",
        side: "sell",
        type: "market",
        qty: "10",
      }).status,
    ).toBe("accepted");
  });

  it("an unknown symbol, a bad lot and an off-tick price are rejected before the gate", () => {
    const { broker } = makeBroker();
    expect(codes(broker.submit({ ...entry("u", "buy", "1", "90.00"), symbol: "ZZZZ" }))).toEqual([
      "UNKNOWN_SYMBOL",
    ]);
    expect(codes(broker.submit(entry("l", "buy", "1.5", "90.00")))).toEqual(["INVALID_ORDER"]);
    expect(codes(broker.submit(entry("t", "buy", "1", "90.005")))).toEqual(["INVALID_ORDER"]);
    expect(
      codes(
        broker.submit({
          idempotencyKey: "x",
          symbol: "AAPL",
          side: "buy",
          type: "limit",
          qty: "1",
        }),
      ),
    ).toEqual(["INVALID_ORDER"]);
    expect(codes(broker.submit("not an order"))).toEqual(["INVALID_ORDER"]);
    expect(codes(broker.submit({ ...entry("e", "buy", "1", "90.00"), extra: true }))).toEqual([
      "INVALID_ORDER",
    ]);
  });
});

describe("daily loss halt", () => {
  // Long 100 at 100.00. Limit: 500.00 of loss in a day. A close at 94.00 loses 600.00.
  const longThenCrash = (over: Parameters<typeof makeBroker>[0] = {}) => {
    const ctx = makeBroker({ risk: { ...LOOSE_RISK, maxLossPerDay: "50000" }, ...over });
    ctx.broker.submit(entry("buy", "buy", "100", "90.00", { timeInForce: "gtc" }));
    ctx.broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-02", "100.00", "100.50", "99.00", "100.00") },
    ]);
    ctx.clock.set("2024-01-03T00:00:00.000Z");
    return ctx;
  };

  it("trips when equity falls by the limit, then rejects new entries for the rest of the day", () => {
    const { broker, clock } = longThenCrash();
    expect(broker.account().halted).toBe(false);
    broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-03", "100.00", "100.00", "93.00", "94.00") },
    ]);
    expect(broker.account().halted).toBe(true);
    expect(broker.events().some((e) => e.type === "daily-loss-halt")).toBe(true);
    clock.set("2024-01-04T00:00:00.000Z");
    const r = broker.submit(entry("again", "buy", "1", "80.00"));
    expect(codes(r)).toContain("DAILY_LOSS_HALT");
    if (r.status === "rejected")
      expect(r.reasons.find((x) => x.code === "DAILY_LOSS_HALT")?.message).toMatch(
        /halted for the day/,
      );
  });

  it("still allows an order that only reduces the position (default), so a halt cannot trap you", () => {
    const { broker, clock } = longThenCrash();
    broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-03", "100.00", "100.00", "93.00", "94.00") },
    ]);
    clock.set("2024-01-04T00:00:00.000Z");
    const exit = broker.submit({
      idempotencyKey: "exit",
      symbol: "AAPL",
      side: "sell",
      type: "market",
      qty: "100",
    });
    expect(exit.status).toBe("accepted");
    // ...but not one that would flip it.
    expect(
      codes(
        broker.submit({
          idempotencyKey: "flip",
          symbol: "AAPL",
          side: "sell",
          type: "market",
          qty: "150",
        }),
      ),
    ).toContain("DAILY_LOSS_HALT");
  });

  it("can be configured to block everything while halted", () => {
    const { broker, clock } = longThenCrash({
      risk: { ...LOOSE_RISK, maxLossPerDay: "50000", allowReduceOnlyWhenHalted: false },
    });
    broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-03", "100.00", "100.00", "93.00", "94.00") },
    ]);
    clock.set("2024-01-04T00:00:00.000Z");
    expect(
      codes(
        broker.submit({
          idempotencyKey: "exit",
          symbol: "AAPL",
          side: "sell",
          type: "market",
          qty: "100",
        }),
      ),
    ).toContain("DAILY_LOSS_HALT");
  });

  it("cancels resting entries when it trips but keeps resting exits", () => {
    const { broker, clock } = longThenCrash();
    broker.submit({
      idempotencyKey: "stop",
      symbol: "AAPL",
      side: "sell",
      type: "stop",
      qty: "100",
      stopPrice: "50.00",
      timeInForce: "gtc",
    });
    broker.submit({
      idempotencyKey: "lim",
      symbol: "AAPL",
      side: "buy",
      type: "limit",
      qty: "5",
      limitPrice: "80.00",
      riskStopPrice: "70.00",
      timeInForce: "gtc",
    });
    clock.set("2024-01-03T00:00:00.000Z");
    broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-03", "100.00", "100.00", "93.00", "94.00") },
    ]);
    const open = broker.openOrders().map((o) => o.idempotencyKey);
    expect(open).toEqual(["stop"]);
  });

  it("the halt lasts the day and the next session day starts fresh", () => {
    const { broker } = longThenCrash();
    const hour = 3_600_000;
    broker.processBars([
      {
        symbol: "AAPL",
        bar: mkBar("2024-01-03T00:00:00.000Z", hour, "100.00", "100.00", "93.00", "94.00"),
      },
    ]);
    expect(broker.riskState.halted).toBe(true);
    // Equity recovering later the same session day does not lift the halt.
    broker.processBars([
      {
        symbol: "AAPL",
        bar: mkBar("2024-01-03T01:00:00.000Z", hour, "94.00", "99.00", "94.00", "99.00"),
      },
    ]);
    expect(broker.riskState.halted).toBe(true);
    broker.processBars([
      {
        symbol: "AAPL",
        bar: mkBar("2024-01-04T00:00:00.000Z", hour, "99.00", "99.50", "98.50", "99.00"),
      },
    ]);
    expect(broker.riskState.halted).toBe(false);
    expect(broker.riskState.ordersToday).toBe(0);
  });

  it("the day's loss includes an overnight gap, measured from the previous close", () => {
    const { broker } = makeBroker({ risk: { ...LOOSE_RISK, maxLossPerDay: "50000" } });
    broker.submit(entry("buy", "buy", "100", "90.00"));
    broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-02", "100.00", "100.00", "100.00", "100.00") },
    ]);
    // Opens 6.00 lower the next morning: a 600.00 loss that all belongs to the new day.
    broker.processBars([
      { symbol: "AAPL", bar: dayBar("2024-01-03", "94.00", "94.50", "93.50", "94.00") },
    ]);
    expect(broker.riskState.halted).toBe(true);
  });
});

describe("kill switch", () => {
  it("cancels open orders, refuses new ones, and resumes only when someone is named", () => {
    const { broker } = makeBroker();
    broker.submit(entry("a", "buy", "1", "90.00", { timeInForce: "gtc" }));
    broker.kill("operator pressed the button");
    expect(broker.openOrders()).toHaveLength(0);
    expect(codes(broker.submit(entry("b", "buy", "1", "90.00")))).toEqual(["KILL_SWITCH"]);
    expect(() => broker.resume("  ")).toThrow();
    broker.resume("the CEO");
    expect(broker.submit(entry("c", "buy", "1", "90.00")).status).toBe("accepted");
    expect(broker.events().filter((e) => e.type === "kill" || e.type === "resume")).toHaveLength(2);
  });
});

describe("idempotency", () => {
  it("the same key and order returns the first order; a different order under that key is rejected", () => {
    const { broker } = makeBroker();
    const a = broker.submit(entry("same", "buy", "5", "90.00"));
    const b = broker.submit(entry("same", "buy", "5", "90.00"));
    expect(a.status).toBe("accepted");
    expect(b.status).toBe("duplicate");
    if (a.status === "accepted" && b.status === "duplicate") expect(b.order.id).toBe(a.order.id);
    expect(broker.orders()).toHaveLength(1);
    expect(codes(broker.submit(entry("same", "buy", "6", "90.00")))).toEqual([
      "IDEMPOTENCY_CONFLICT",
    ]);
  });
});

describe("every order passes through the gate", () => {
  it("the book never holds an order without a gate receipt", () => {
    const { broker } = makeBroker({ costs: FREE });
    for (let i = 0; i < 5; i++) broker.submit(entry(`k${i}`, "buy", "1", "90.00"));
    expect(broker.orders().length).toBe(5);
    expect(broker.gateBypasses()).toBe(0);
    for (const o of broker.orders()) expect(o.gateStamp).toMatch(/^[a-f0-9]{64}$/);
  });
});
