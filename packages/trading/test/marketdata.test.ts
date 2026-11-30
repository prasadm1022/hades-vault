import { describe, expect, it } from "vitest";
import {
  CsvMarketData,
  LookAheadError,
  MarketDataError,
  PointInTimeData,
  toUnits,
  type MarketDataErrorCode,
} from "../src/index";
import { AAPL, AAPL_INST, WEEK_ROWS, aaplData, csvOf } from "./helpers";

const refuses = (fn: () => unknown, code: MarketDataErrorCode): MarketDataError => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(MarketDataError);
    expect((e as MarketDataError).code).toBe(code);
    return e as MarketDataError;
  }
  throw new Error(`expected MarketDataError ${code}, nothing was thrown`);
};

const px = (s: string): bigint => toUnits(s, AAPL_INST.priceScale);

describe("reading CSV bars", () => {
  it("reads decimal prices into exact units and works out each bar's close time", () => {
    const d = aaplData();
    const bars = d.barsAsOf("AAPL", "2024-12-31");
    expect(bars).toHaveLength(5);
    expect(bars[0]).toEqual({
      ts: "2024-01-01T00:00:00.000Z",
      closeTs: "2024-01-02T00:00:00.000Z",
      open: px("100.00"),
      high: px("101.00"),
      low: px("99.00"),
      close: px("100.00"),
      volume: 1_000_000n,
    });
    expect(d.closeTimes("AAPL")[4]).toBe("2024-01-06T00:00:00.000Z");
    expect(d.symbols()).toEqual(["AAPL"]);
    expect(d.instrument("AAPL").tickSize).toBe("0.01");
  });

  it("takes columns in any order, quoted fields, CRLF line ends and a byte order mark", () => {
    const text =
      "﻿Volume,Close,Low,High,Open,Timestamp\r\n" +
      '"1000",100.50,99.00,101.00,100.00,"2024-01-02T00:00:00Z"\r\n' +
      "2000,101.00,100.00,102.00,100.50,2024-01-03\r\n";
    const d = new CsvMarketData([{ instrument: AAPL, csv: text, interval: "1d" }]);
    const bars = d.barsAsOf("AAPL", "2025-01-01");
    expect(bars.map((b) => [b.ts, b.open, b.close, b.volume])).toEqual([
      ["2024-01-02T00:00:00.000Z", px("100.00"), px("100.50"), 1000n],
      ["2024-01-03T00:00:00.000Z", px("100.50"), px("101.00"), 2000n],
    ]);
  });

  it("hands out frozen bars and lists, so a strategy cannot rewrite history", () => {
    const d = aaplData();
    const bars = d.barsAsOf("AAPL", "2025-01-01");
    expect(Object.isFrozen(bars)).toBe(true);
    expect(Object.isFrozen(bars[0])).toBe(true);
    expect(() => (bars as unknown as { push(x: unknown): void }).push({})).toThrow(TypeError);
    expect(() => {
      (bars[0] as unknown as { close: bigint }).close = 1n;
    }).toThrow(TypeError);
    expect(d.barsAsOf("AAPL", "2025-01-01")[0]?.close).toBe(px("100.00"));
  });
});

describe("point in time: nothing is returned before it closed", () => {
  const d = aaplData();

  it("a bar appears at its close time and not a millisecond before", () => {
    // The 2024-01-02 bar opens 2024-01-02T00:00Z and closes 2024-01-03T00:00Z.
    expect(d.barsAsOf("AAPL", "2024-01-01T23:59:59.999Z")).toHaveLength(0);
    expect(d.barsAsOf("AAPL", "2024-01-02T00:00:00.000Z")).toHaveLength(1); // Jan 1 closed
    expect(d.barsAsOf("AAPL", "2024-01-02T23:59:59.999Z")).toHaveLength(1); // Jan 2 still open
    expect(d.barsAsOf("AAPL", "2024-01-03T00:00:00.000Z")).toHaveLength(2);
    expect(d.barsAsOf("AAPL", "2024-01-03T00:00:00.000Z").map((b) => b.close)).toEqual([
      px("100.00"),
      px("101.00"),
    ]);
  });

  it("returns at most the most recent `last` bars, oldest first", () => {
    const got = d.barsAsOf("AAPL", "2024-01-05T00:00:00.000Z", 2);
    expect(got.map((b) => b.ts.slice(0, 10))).toEqual(["2024-01-03", "2024-01-04"]);
    expect(d.barsAsOf("AAPL", "2024-01-05", 0)).toHaveLength(0);
    expect(() => d.barsAsOf("AAPL", "2024-01-05", -1)).toThrow(RangeError);
    expect(() => d.barsAsOf("AAPL", "2024-01-05", 1.5)).toThrow(RangeError);
  });

  it("refuses an unknown symbol and a time that is not a time", () => {
    refuses(() => d.barsAsOf("MSFT", "2024-01-05"), "UNKNOWN_SYMBOL");
    expect(() => d.barsAsOf("AAPL", "tomorrow")).toThrow();
  });

  it("the strategy's view is fixed at one time and cannot be moved forward", () => {
    const seen: string[] = [];
    const view = new PointInTimeData(d, "2024-01-04T00:00:00.000Z", (m) => seen.push(m));
    expect(view.asOf).toBe("2024-01-04T00:00:00.000Z");
    expect(view.latest("AAPL")?.close).toBe(px("103.00")); // the Jan 3 bar closed at that instant
    expect(view.last("AAPL", 10)).toHaveLength(3);
    expect(view.barsUntil("AAPL", "2024-01-02T00:00:00Z")).toHaveLength(1); // the past is fine
    expect(view.barsUntil("AAPL", "2024-01-04T00:00:00Z")).toHaveLength(3); // so is now
    expect(seen).toEqual([]);
    expect(() => view.barsUntil("AAPL", "2024-01-04T00:00:00.001Z")).toThrow(LookAheadError);
    expect(() => view.barsUntil("AAPL", "2030-01-01")).toThrow(/replay is at 2024-01-04/);
    expect(seen).toHaveLength(2); // the replayer is told, even if the strategy catches the error
  });

  it("the view holds the provider privately: nothing to reach through it", () => {
    const view = new PointInTimeData(d, "2024-01-03T00:00:00.000Z");
    expect(Object.keys(view)).toEqual([]);
    expect(Object.getOwnPropertyNames(view)).toEqual([]);
    expect(Reflect.ownKeys(view)).toEqual([]);
    for (const name of [
      "data",
      "provider",
      "source",
      "next",
      "peek",
      "all",
      "closeTimes",
      "quality",
    ]) {
      expect((view as unknown as Record<string, unknown>)[name]).toBeUndefined();
    }
  });
});

describe("gap detection", () => {
  const gapsOf = (rows: readonly string[], extra: Record<string, unknown> = {}) =>
    aaplData(rows, extra).quality("AAPL");

  it("a clean week and the weekend after it are not a gap", () => {
    const q = gapsOf([...WEEK_ROWS, "2024-01-08,105.00,106.00,104.00,105.50,1000000"]);
    expect(q).toMatchObject({ ok: true, gaps: [], missingBars: 0, missingDays: [], bars: 6 });
    expect(q.first).toBe("2024-01-01T00:00:00.000Z");
    expect(q.last).toBe("2024-01-09T00:00:00.000Z");
  });

  it("a missing Wednesday is one gap of one bar", () => {
    const rows = WEEK_ROWS.filter((r) => !r.startsWith("2024-01-03"));
    const q = gapsOf(rows);
    expect(q.ok).toBe(false);
    expect(q.gaps).toEqual([
      { from: "2024-01-03T00:00:00.000Z", to: "2024-01-03T00:00:00.000Z", missingBars: 1 },
    ]);
    expect(q.missingBars).toBe(1);
    expect(q.missingDays).toEqual(["2024-01-03"]);
  });

  it("consecutive missing bars are one run, even across a weekend", () => {
    const rows = [
      WEEK_ROWS[0],
      WEEK_ROWS[3],
      "2024-01-09,105.00,106.00,104.00,105.50,1000000",
    ] as string[];
    // Present: Mon 1, Thu 4, Tue 9. Missing: Tue 2, Wed 3, then Fri 5 and Mon 8 (Sat and Sun are not sessions).
    const q = gapsOf(rows);
    expect(q.gaps).toEqual([
      { from: "2024-01-02T00:00:00.000Z", to: "2024-01-03T00:00:00.000Z", missingBars: 2 },
      { from: "2024-01-05T00:00:00.000Z", to: "2024-01-08T00:00:00.000Z", missingBars: 2 },
    ]);
    expect(q.missingDays).toEqual(["2024-01-02", "2024-01-03", "2024-01-05", "2024-01-08"]);
  });

  it("a listed holiday is not a gap, and `always` sessions count weekends", () => {
    const rows = WEEK_ROWS.filter((r) => !r.startsWith("2024-01-03"));
    expect(gapsOf(rows, { holidays: ["2024-01-03"] }).ok).toBe(true);
    const monday = [...WEEK_ROWS, "2024-01-08,105.00,106.00,104.00,105.50,1000000"];
    expect(gapsOf(monday, { sessions: "always" }).missingDays).toEqual([
      "2024-01-06",
      "2024-01-07",
    ]);
  });

  it("works for intraday bars on the grid of the first bar", () => {
    const q = aaplData(
      [
        "2024-01-02T14:30:00Z,100.00,101.00,99.00,100.50,1000",
        "2024-01-02T15:30:00Z,100.50,101.00,100.00,100.80,1000",
        "2024-01-02T17:30:00Z,100.80,101.50,100.60,101.00,1000",
      ],
      { interval: "1h" },
    ).quality("AAPL");
    expect(q.gaps).toEqual([
      { from: "2024-01-02T16:30:00.000Z", to: "2024-01-02T16:30:00.000Z", missingBars: 1 },
    ]);
    expect(q.interval).toBe("1h");
  });

  it("reports a single bar and nothing else as a clean series", () => {
    expect(gapsOf([WEEK_ROWS[0]] as string[])).toMatchObject({ ok: true, bars: 1 });
  });
});

describe("bad data is refused, with every problem named", () => {
  const bad = (
    rows: readonly string[],
    code: MarketDataErrorCode,
    extra: Record<string, unknown> = {},
  ) => refuses(() => aaplData(rows, extra), code);

  it("duplicate bars", () => {
    const e = bad(
      [WEEK_ROWS[0], WEEK_ROWS[1], WEEK_ROWS[1], WEEK_ROWS[2]] as string[],
      "DUPLICATE_BAR",
    );
    expect(e.problems).toEqual(["line 4: duplicate bar for 2024-01-02T00:00:00.000Z"]);
    expect(e.message).toMatch(/AAPL/);
  });

  it("the same instant written two ways is still a duplicate", () => {
    bad(
      [
        "2024-01-02,100.00,101.00,99.00,100.00,10",
        "2024-01-02T00:00:00Z,100.00,101.00,99.00,100.00,10",
      ],
      "DUPLICATE_BAR",
    );
  });

  it("bars out of order", () => {
    const e = bad([WEEK_ROWS[2], WEEK_ROWS[1]] as string[], "OUT_OF_ORDER");
    expect(e.problems[0]).toMatch(/line 3/);
  });

  it("bars off the interval grid", () => {
    bad(
      [WEEK_ROWS[0], "2024-01-03T12:00:00Z,100.00,101.00,99.00,100.00,10"] as string[],
      "OFF_GRID",
    );
  });

  it("unreadable rows, each with its line number", () => {
    const cases: [string, RegExp][] = [
      ["2024-01-02,100.00,99.00,101.00,100.00,10", /line 2: .*high is below low/],
      ["2024-01-02,-1.00,101.00,99.00,100.00,10", /line 2/],
      ["2024-01-02,0.00,101.00,99.00,100.00,10", /prices must be positive/],
      ["2024-01-02,100.001,101.00,99.00,100.00,10", /more than 2 decimal places/],
      ["2024-01-02,100.00,101.00,99.00,100.00,1.5", /volume.*decimal places/],
      ["2024-01-02,100.00,101.00,99.00,100.00,-5", /line 2/],
      ["2024-01-02,100.00,101.00,99.00,100.00,", /line 2/],
      ["2024-01-02,abc,101.00,99.00,100.00,10", /not a plain decimal/],
      ["2024-01-02,1e2,101.00,99.00,100.00,10", /not a plain decimal/],
      ["2024-01-02,100.00,101.00,99.00,100.00", /expected 6 fields, found 5/],
      ["2024-02-30,100.00,101.00,99.00,100.00,10", /calendar date|real date/],
      ["yesterday,100.00,101.00,99.00,100.00,10", /ISO-8601/],
      ["2024-01-02,100.00,101.00,99.00,102.00,10", /close is outside the high-low range/],
    ];
    for (const [row, re] of cases) {
      const e = bad([row], "BAD_ROW");
      expect(e.problems[0], row).toMatch(re);
    }
  });

  it("reports several bad rows together, but no more than twenty", () => {
    const rows = Array.from(
      { length: 30 },
      (_, i) => `2024-01-${String(i + 1).padStart(2, "0")},x,1,1,1,1`,
    );
    const e = bad(rows, "BAD_ROW");
    expect(e.problems).toHaveLength(20);
    expect(e.problems[19]).toMatch(/line 21/);
  });

  it("prices that are not a multiple of the tick", () => {
    const tick5 = { symbol: "XYZ", tickSize: "0.05", lotSize: "1", currency: "USD" };
    const make = (px: string) =>
      new CsvMarketData([
        {
          instrument: tick5,
          csv: csvOf([`2024-01-02,${px},${px},${px},${px},10`]),
          interval: "1d",
        },
      ]);
    expect(make("10.05").barsAsOf("XYZ", "2025-01-01")).toHaveLength(1);
    const e = refuses(() => make("10.02"), "BAD_ROW");
    expect(e.problems[0]).toMatch(/not a multiple of the tick size 0.05/);
  });

  it("a header that is not exactly the six columns", () => {
    const withHeader = (h: string) =>
      new CsvMarketData([
        { instrument: AAPL, csv: `${h}\n2024-01-02,1,1,1,1,1\n`, interval: "1d" },
      ]);
    refuses(() => withHeader("timestamp,open,high,low,close"), "BAD_CSV");
    refuses(() => withHeader("timestamp,open,high,low,close,volume,adj_close"), "BAD_CSV");
    refuses(() => withHeader("timestamp,open,high,low,close,close"), "BAD_CSV");
    refuses(() => withHeader("date,open,high,low,close,volume"), "BAD_CSV");
  });

  it("an empty file, a header with no bars and an unterminated quote", () => {
    refuses(() => new CsvMarketData([{ instrument: AAPL, csv: "", interval: "1d" }]), "BAD_CSV");
    refuses(
      () => new CsvMarketData([{ instrument: AAPL, csv: csvOf([]), interval: "1d" }]),
      "BAD_CSV",
    );
    refuses(
      () =>
        new CsvMarketData([
          { instrument: AAPL, csv: `${csvOf([])}"2024-01-02,1,1,1,1,1\n`, interval: "1d" },
        ]),
      "BAD_CSV",
    );
  });

  it("bad configuration", () => {
    const csv = csvOf([WEEK_ROWS[0]]);
    refuses(() => new CsvMarketData([]), "BAD_CONFIG");
    refuses(() => new CsvMarketData([{ instrument: AAPL, csv, interval: "2d" }]), "BAD_CONFIG");
    refuses(
      () => new CsvMarketData([{ instrument: AAPL, csv, interval: "1d", extra: 1 }]),
      "BAD_CONFIG",
    );
    refuses(
      () =>
        new CsvMarketData([{ instrument: { ...AAPL, symbol: "bad symbol" }, csv, interval: "1d" }]),
      "BAD_CONFIG",
    );
    refuses(() => new CsvMarketData([{ instrument: AAPL, csv: 42, interval: "1d" }]), "BAD_CONFIG");
    refuses(
      () =>
        new CsvMarketData([
          { instrument: AAPL, csv, interval: "1d" },
          { instrument: AAPL, csv, interval: "1d" },
        ]),
      "BAD_CONFIG",
    );
  });

  it("a series that would need millions of slots to check", () => {
    refuses(
      () =>
        aaplData(
          [
            "2000-01-03T00:00:00Z,1.00,1.00,1.00,1.00,1",
            "2200-01-03T00:00:00Z,1.00,1.00,1.00,1.00,1",
          ],
          {
            interval: "1m",
          },
        ),
      "TOO_LARGE",
    );
  });
});

describe("several symbols", () => {
  it("keeps each series apart and lists symbols in order", () => {
    const msft = { symbol: "MSFT", tickSize: "0.01", lotSize: "1", currency: "USD" };
    const d = new CsvMarketData([
      {
        instrument: msft,
        csv: csvOf(["2024-01-02,300.00,301.00,299.00,300.50,10"]),
        interval: "1d",
      },
      { instrument: AAPL, csv: csvOf([WEEK_ROWS[0]]), interval: "1d" },
    ]);
    expect(d.symbols()).toEqual(["AAPL", "MSFT"]);
    expect(d.barsAsOf("MSFT", "2025-01-01")[0]?.close).toBe(px("300.50"));
    expect(d.barsAsOf("AAPL", "2025-01-01")[0]?.close).toBe(px("100.00"));
  });
});
