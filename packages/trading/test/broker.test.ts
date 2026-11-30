import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import { Lesson } from "@hades/schemas";
import {
  ManualClock,
  PaperBroker,
  Portfolio,
  isSettled,
  lessonUnlocksAt,
  reconcile,
  settledTrades,
  toUnits,
  type Broker,
  type Fill,
} from "../src/index";
import { AAPL, AAPL_INST, dayBar, entry, makeBroker, mkTrade, brokerConfig } from "./helpers";

const SRC = join(__dirname, "..", "src");
const files = readdirSync(SRC)
  .filter((f) => f.endsWith(".ts"))
  .sort();
const code = (f: string): string =>
  readFileSync(join(SRC, f), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

/** Run the same little session on a broker: buy on day 1, sell on day 3, marking each close. */
function session(broker: PaperBroker, clock: ManualClock): void {
  const bars = [
    dayBar("2024-01-02", "100.00", "103.00", "99.00", "102.00"),
    dayBar("2024-01-03", "102.00", "106.00", "101.00", "105.00"),
    dayBar("2024-01-04", "105.00", "107.00", "100.00", "101.00"),
  ];
  expect(broker.submit(entry("b1", "buy", "50", "90.00")).status).toBe("accepted");
  for (const [i, bar] of bars.entries()) {
    clock.set(bar.closeTs);
    broker.processBars([{ symbol: "AAPL", bar }]);
    if (i === 1) {
      expect(
        broker.submit({
          idempotencyKey: "s1",
          symbol: "AAPL",
          side: "sell",
          type: "market",
          qty: "50",
        }).status,
      ).toBe("accepted");
    }
  }
}

describe("paper broker is deterministic with a seeded clock", () => {
  const costs = { slippageBps: 3, jitterBps: 5, feeBps: 1, maxParticipationBps: 10_000 };

  it("the same config, seed and bars give the same books, byte for byte", () => {
    const a = makeBroker({ costs, seed: 7 });
    const b = makeBroker({ costs, seed: 7 });
    session(a.broker, a.clock);
    session(b.broker, b.clock);
    expect(a.broker.fills().length).toBeGreaterThan(0);
    expect(a.broker.stateDigest()).toBe(b.broker.stateDigest());
    expect(a.broker.fills()).toEqual(b.broker.fills());
  });

  it("a different seed gives different jitter, and so different fills", () => {
    const a = makeBroker({ costs, seed: 7 });
    const b = makeBroker({ costs, seed: "another seed" });
    session(a.broker, a.clock);
    session(b.broker, b.clock);
    expect(a.broker.stateDigest()).not.toBe(b.broker.stateDigest());
  });

  it("the clock is the only time it knows: no wall clock, and time cannot go backwards", () => {
    const clock = new ManualClock("2024-01-02T00:00:00.000Z");
    expect(() => clock.set("2024-01-01T00:00:00.000Z")).toThrow(/backwards/);
    expect(() => clock.advance(-1)).toThrow();
    const a = makeBroker({ costs, seed: 7 }, "2024-01-02T00:00:00.000Z");
    expect(a.broker.submit(entry("b1", "buy", "1", "90.00")).status).toBe("accepted");
    expect(a.broker.getOrder("paper-ord-000001")?.submittedAt).toBe("2024-01-02T00:00:00.000Z");
  });

  it("books that never diverged reconcile to the cent", () => {
    const a = makeBroker({ costs, seed: 7 });
    session(a.broker, a.clock);
    expect(a.broker.reconcile()).toEqual({ ok: true, problems: [] });
    expect(a.broker.gateBypasses()).toBe(0);
  });
});

describe("paper only: nothing here can route a live order", () => {
  it("the broker's mode is the literal paper, in the type and at run time", () => {
    const { broker } = makeBroker();
    expect(broker.mode).toBe("paper");
    expectTypeOf(broker.mode).toEqualTypeOf<"paper">();
    expectTypeOf<Broker["mode"]>().toEqualTypeOf<"paper">();
    // A live broker cannot be passed where a Broker is wanted.
    // @ts-expect-error mode "live" is not assignable to "paper"
    const live: Broker = { ...broker, mode: "live" };
    expect(live.mode).toBe("live"); // only a lie in a test: the type system refused it above
  });

  it("the config has no mode, credential or endpoint to set", () => {
    const clock = new ManualClock("2024-01-02T00:00:00.000Z");
    for (const extra of [
      { mode: "live" },
      { live: true },
      { apiKey: "x" },
      { endpoint: "https://broker.example" },
      { credentials: {} },
    ]) {
      expect(
        () => new PaperBroker({ ...brokerConfig(), ...extra }, { clock }),
        JSON.stringify(extra),
      ).toThrow();
    }
  });

  it("the source reaches no network, file, process or wall clock, and names no live mode", () => {
    const banned = [
      /\bfetch\s*\(/,
      /\bXMLHttpRequest\b/,
      /\bWebSocket\b/,
      /\bEventSource\b/,
      /\bprocess\./,
      /\bchild_process\b/,
      /\bMath\.random\b/,
      /\bDate\.now\b/,
      /\bnew Date\s*\(\s*\)/,
      /\beval\s*\(/,
      /\bnew Function\b/,
      /\brequire\s*\(/,
      /mode\s*[:=]\s*["']live["']/,
      /["']live["']\s*\)/,
    ];
    for (const f of files) {
      const text = code(f);
      for (const re of banned) expect(re.test(text), `${f} matches ${re}`).toBe(false);
      const specs = [...text.matchAll(/(?:from|import)\s+["']([^"']+)["']/g)].map((m) => m[1]);
      for (const spec of specs) {
        expect(
          spec !== undefined &&
            (spec.startsWith("./") || spec === "zod" || spec === "@hades/schemas"),
          `${f} imports ${spec}`,
        ).toBe(true);
      }
    }
  });
});

describe("closed trades expose when they settle", () => {
  /** Buy on the primed bar's close, sell on the next day's bar: one closed trade. */
  function roundTrip(lag?: number) {
    const { broker, clock } = makeBroker(lag === undefined ? {} : { settlementLagHours: lag });
    broker.submit(entry("b", "buy", "10", "90.00"));
    const d1 = dayBar("2024-01-02", "100.00", "102.00", "99.00", "101.00");
    clock.set(d1.closeTs);
    broker.processBars([{ symbol: "AAPL", bar: d1 }]);
    broker.submit({ idempotencyKey: "s", symbol: "AAPL", side: "sell", type: "market", qty: "10" });
    const d2 = dayBar("2024-01-03", "103.00", "104.00", "102.00", "103.50");
    clock.set(d2.closeTs);
    broker.processBars([{ symbol: "AAPL", bar: d2 }]);
    return broker.closedTrades();
  }

  it("settledAt is the close of the trade plus the lag, 24 hours by default", () => {
    const [t] = roundTrip();
    // The sell fills at the 3 Jan open (103.00); the fill is known when that bar closes, 4 Jan 00:00Z.
    expect(t?.closedAt).toBe("2024-01-04T00:00:00.000Z");
    expect(t?.settledAt).toBe("2024-01-05T00:00:00.000Z");
    // bought 10 at the 2 Jan open (100.00), sold 10 at 103.00, no costs: 30.00
    expect(t?.netPnl).toBe(3_000n);
  });

  it("the lag is configurable, down to none and up to a month", () => {
    expect(roundTrip(0)[0]?.settledAt).toBe("2024-01-04T00:00:00.000Z");
    expect(roundTrip(72)[0]?.settledAt).toBe("2024-01-07T00:00:00.000Z");
    expect(() => makeBroker({ settlementLagHours: -1 })).toThrow();
    expect(() => makeBroker({ settlementLagHours: 24 * 31 })).toThrow();
  });

  it("a trade is final at its settledAt and not a moment before", () => {
    const [t] = roundTrip();
    expect(t).toBeDefined();
    if (!t) return;
    expect(isSettled(t, "2024-01-04T23:59:59.999Z")).toBe(false);
    expect(isSettled(t, "2024-01-05T00:00:00.000Z")).toBe(true);
    expect(settledTrades([t], "2024-01-04T12:00:00Z")).toEqual([]);
    expect(settledTrades([t], "2024-01-06")).toEqual([t]);
    expect(() => isSettled(t, "soon")).toThrow();
  });

  it("a lesson from several trades waits for the last of them", () => {
    const a = mkTrade("a", "2024-03-01", 10n); // settles 2 Mar 21:00Z
    const b = mkTrade("b", "2024-03-05", -5n); // settles 6 Mar 21:00Z
    expect(lessonUnlocksAt([a, b])).toBe("2024-03-06T21:00:00.000Z");
    expect(lessonUnlocksAt([b, a])).toBe("2024-03-06T21:00:00.000Z");
    expect(lessonUnlocksAt([])).toBeUndefined();
  });

  it("the time is in the form a lesson's unlocksAt accepts", () => {
    const [t] = roundTrip();
    expect(t).toBeDefined();
    const unlocksAt = lessonUnlocksAt(t ? [t] : []);
    expect(unlocksAt).toBe("2024-01-05T00:00:00.000Z");
    expect(Lesson.shape.unlocksAt.safeParse(unlocksAt).success).toBe(true);
    expect(Lesson.shape.unlocksAt.safeParse("not a time").success).toBe(false);
  });
});

describe("reconciliation against the fills", () => {
  const inst = new Map([["AAPL", AAPL_INST]]);
  const fill: Fill = {
    id: "f1",
    orderId: "o1",
    symbol: AAPL.symbol,
    side: "buy",
    qty: 10n,
    price: toUnits("100.00", 2),
    refPrice: toUnits("100.00", 2),
    notional: 100_000n,
    fee: 50n,
    slippageCost: 0n,
    ts: "2024-01-02T00:00:00.000Z",
    barTs: "2024-01-01T00:00:00.000Z",
    day: "2024-01-01",
  };
  const book = () =>
    new Portfolio({
      initialCash: 1_000_000n,
      currencyScale: 2,
      instruments: inst,
      settlementLagMs: 0,
    });

  it("passes when the books are what the fills say", () => {
    const p = book();
    p.applyFill(fill);
    expect(p.cash).toBe(1_000_000n - 100_000n - 50n);
    expect(reconcile(p, [fill])).toEqual({ ok: true, problems: [] });
  });

  it("names what is wrong when a fill goes missing from the ledger or an update was skipped", () => {
    const p = book();
    p.applyFill(fill);
    const missingFill = reconcile(p, []);
    expect(missingFill.ok).toBe(false);
    expect(missingFill.problems.join(" ")).toMatch(/cash/);
    expect(missingFill.problems.join(" ")).toMatch(/AAPL quantity/);
    const extraFill = reconcile(book(), [fill]);
    expect(extraFill.ok).toBe(false);
    expect(extraFill.problems.join(" ")).toMatch(/cash/);
  });
});
