import { describe, expect, it } from "vitest";
import {
  buildScorecard,
  isqrt,
  renderScorecardJson,
  renderScorecardMarkdown,
  type ClosedTrade,
  type EquityPoint,
  type ScorecardInput,
} from "../src/index";
import { mkTrade } from "./helpers";

/**
 * Every figure below was worked out by hand from the inputs shown, not read back from the engine.
 * Money is USD at two decimals, so 100000 minor units are 1,000.00 USD.
 */
const base = { currency: "USD", currencyScale: 2, initialEquity: 100_000n } as const;

/** Ten trades, one per day, in minor units: 5 wins, 4 losses, 1 breakeven. */
const NETS = [500n, -200n, 300n, -100n, 0n, 700n, -400n, 200n, -300n, 100n];
const tenTrades = (): ClosedTrade[] =>
  NETS.map((n, i) =>
    mkTrade(`t${i + 1}`, `2024-03-${String(i + 1).padStart(2, "0")}`, n, {
      fees: 10n,
      slippageCost: 5n,
    }),
  );

describe("trade statistics (hand-computed)", () => {
  const card = buildScorecard({ ...base, trades: tenTrades() });

  it("counts wins, losses and breakeven trades", () => {
    // wins 500+300+700+200+100 = 1800; losses 200+100+400+300 = 1000; one trade at 0
    expect(card.trades).toEqual({ count: 10, wins: 5, losses: 4, breakeven: 1 });
    expect(card.grossProfit).toBe("1800");
    expect(card.grossLoss).toBe("1000");
  });

  it("hit rate is wins over all closed trades", () => {
    expect(card.hitRate).toBe("0.500000"); // 5 / 10, the breakeven trade is not a win
  });

  it("expected value is the mean net P&L per trade", () => {
    expect(card.expectedValuePerTrade).toBe("80"); // (1800 - 1000) / 10
    expect(card.averageWin).toBe("360"); // 1800 / 5
    expect(card.averageLoss).toBe("250"); // 1000 / 4
    expect(card.payoffRatio).toBe("1.4400"); // 360 / 250
  });

  it("profit factor is gross profit over gross loss", () => {
    expect(card.profitFactor).toBe("1.8000"); // 1800 / 1000
  });

  it("cost-adjusted return separates fees and slippage from the net result", () => {
    // fees 10 x 10 = 100, slippage 5 x 10 = 50, net 800, so frictionless 800 + 100 + 50 = 950
    expect(card.costs).toEqual({
      netPnl: "800",
      fees: "100",
      slippageCost: "50",
      frictionlessPnl: "950",
      netReturn: "0.008000", // 800 / 100000
      frictionlessReturn: "0.009500", // 950 / 100000
      costDrag: "0.001500", // 150 / 100000
    });
    // The identity that ties them together.
    expect(
      BigInt(card.costs.frictionlessPnl) -
        BigInt(card.costs.fees) -
        BigInt(card.costs.slippageCost),
    ).toBe(BigInt(card.costs.netPnl));
  });

  it("rounds half away from zero, for gains and for losses", () => {
    const up = buildScorecard({
      ...base,
      trades: [mkTrade("a", "2024-03-01", 1n), mkTrade("b", "2024-03-02", 2n)],
    });
    expect(up.expectedValuePerTrade).toBe("2"); // 3 / 2 = 1.5 rounds to 2
    expect(up.averageWin).toBe("2");
    const down = buildScorecard({
      ...base,
      trades: [mkTrade("a", "2024-03-01", -1n), mkTrade("b", "2024-03-02", -2n)],
    });
    expect(down.expectedValuePerTrade).toBe("-2"); // -1.5 rounds to -2
    expect(down.averageLoss).toBe("2");
  });
});

describe("drawdown (hand-computed)", () => {
  it("from closed trades: the equity path and the worst fall from a peak", () => {
    // 100000 -> 100500, 100300, 100600, 100500, 100500, 101200, 100800, 101000, 100700, 100800
    // the peak is 101200 (day 6) and the lowest point after it is 100700 (day 9): 500 down
    const card = buildScorecard({ ...base, trades: tenTrades() });
    expect(card.basis).toBe("closed-trades");
    expect(card.drawdown).toEqual({
      maxMinor: "500",
      maxFraction: "0.004941", // 500 / 101200 = 0.0049407...
      peakAt: "2024-03-06T21:00:00.000Z",
      troughAt: "2024-03-09T21:00:00.000Z",
    });
    expect(card.finalEquity).toBe("100800");
    expect(card.warnings.join(" ")).toMatch(/closed trades only/);
  });

  it("counts a fall below the starting equity", () => {
    const card = buildScorecard({ ...base, trades: [mkTrade("a", "2024-03-01", -1_000n)] });
    expect(card.drawdown.maxMinor).toBe("1000");
    expect(card.drawdown.maxFraction).toBe("0.010000"); // 1000 / 100000
    expect(card.drawdown.peakAt).toBeNull(); // the peak was the starting equity
  });

  it("the biggest fall in money and the biggest in percent can be different falls", () => {
    const points = (xs: [string, string, bigint][]): EquityPoint[] =>
      xs.map(([ts, day, equity]) => ({ ts, day, equity, grossExposure: 0n }));
    const card = buildScorecard({
      currency: "USD",
      currencyScale: 2,
      initialEquity: 1_000n,
      trades: [],
      equity: points([
        ["2024-01-01T21:00:00.000Z", "2024-01-01", 500n], // 1000 -> 500: 500 down, half of the peak
        ["2024-01-02T21:00:00.000Z", "2024-01-02", 10_000n],
        ["2024-01-03T21:00:00.000Z", "2024-01-03", 9_000n], // 10000 -> 9000: 1000 down, a tenth
      ]),
    });
    expect(card.drawdown.maxMinor).toBe("1000");
    expect(card.drawdown.maxFraction).toBe("0.500000");
    expect(card.drawdown.peakAt).toBe("2024-01-02T21:00:00.000Z");
    expect(card.drawdown.troughAt).toBe("2024-01-03T21:00:00.000Z");
  });

  it("no equity at all means no drawdown", () => {
    const card = buildScorecard({ ...base, trades: [] });
    expect(card.drawdown).toEqual({
      maxMinor: "0",
      maxFraction: "0.000000",
      peakAt: null,
      troughAt: null,
    });
  });
});

describe("daily Sharpe (hand-computed)", () => {
  // Start 10,000,000 minor. Day 1 closes +1%, day 2 +2%, day 3 +3%:
  //   10,100,000  then x1.02 = 10,302,000  then x1.03 = 10,611,060.
  // mean = 0.02; deviations -0.01, 0, +0.01; sample variance = 0.0002 / 2 = 0.0001; sd = 0.01.
  // Sharpe = 0.02 / 0.01 = 2 exactly; annualised = 2 x sqrt(252) = 31.7490157...
  const eq = (ts: string, equity: bigint): EquityPoint => ({
    ts,
    day: ts.slice(0, 10),
    equity,
    grossExposure: 0n,
  });
  const input: ScorecardInput = {
    currency: "USD",
    currencyScale: 2,
    initialEquity: 10_000_000n,
    trades: [],
    equity: [
      eq("2024-04-01T15:00:00.000Z", 9_900_000n), // an intraday low, not the day's close
      eq("2024-04-01T21:00:00.000Z", 10_100_000n),
      eq("2024-04-02T21:00:00.000Z", 10_302_000n),
      eq("2024-04-03T21:00:00.000Z", 10_611_060n),
    ],
  };

  it("uses the last point of each day and the sample standard deviation", () => {
    const card = buildScorecard(input);
    expect(card.basis).toBe("marked-equity");
    expect(card.sharpe).toEqual({
      days: 3,
      meanDailyReturn: "0.020000",
      stdevDailyReturn: "0.010000",
      daily: "2.0000",
      annualised: "31.7490",
    });
    expect(card.daily.map((d) => [d.day, d.return])).toEqual([
      ["2024-04-01", "0.010000"],
      ["2024-04-02", "0.020000"],
      ["2024-04-03", "0.030000"],
    ]);
  });

  it("marked equity sees the intraday low that closed trades would hide", () => {
    const card = buildScorecard(input);
    expect(card.drawdown.maxMinor).toBe("100000"); // 10,000,000 -> 9,900,000
    expect(card.drawdown.maxFraction).toBe("0.010000");
  });

  it("is independent of the order the points arrive in", () => {
    const shuffled = { ...input, equity: [...(input.equity ?? [])].reverse() };
    expect(renderScorecardJson(buildScorecard(shuffled))).toBe(
      renderScorecardJson(buildScorecard(input)),
    );
  });

  it("says why it cannot compute a ratio instead of printing nonsense", () => {
    const one = buildScorecard({ ...input, equity: [eq("2024-04-01T21:00:00.000Z", 10_100_000n)] });
    expect(one.sharpe.daily).toBeNull();
    expect(one.warnings.join(" ")).toMatch(/at least two daily returns/);
    // Two identical returns have no spread.
    const flat = buildScorecard({
      ...input,
      equity: [
        eq("2024-04-01T21:00:00.000Z", 10_100_000n),
        eq("2024-04-02T21:00:00.000Z", 10_201_000n),
      ],
    });
    expect(flat.sharpe.daily).toBeNull();
    expect(flat.sharpe.annualised).toBeNull();
    expect(flat.warnings.join(" ")).toMatch(/no variation/);
  });

  it("isqrt is exact", () => {
    expect(isqrt(0n)).toBe(0n);
    expect(isqrt(1n)).toBe(1n);
    expect(isqrt(15n)).toBe(3n);
    expect(isqrt(16n)).toBe(4n);
    expect(isqrt(10n ** 36n)).toBe(10n ** 18n);
    expect(isqrt(10n ** 36n - 1n)).toBe(10n ** 18n - 1n);
    expect(() => isqrt(-1n)).toThrow();
  });
});

describe("Brier score and calibration (hand-computed)", () => {
  const sig = (id: string, probability: string, outcome: boolean) => ({ id, probability, outcome });

  it("scores four forecasts", () => {
    // errors: 0.9 vs 1 -> 0.01; 0.8 vs 0 -> 0.64; 0.3 vs 0 -> 0.09; 0.6 vs 1 -> 0.16; mean 0.90 / 4
    const card = buildScorecard({
      ...base,
      trades: [],
      signals: [
        sig("a", "0.9", true),
        sig("b", "0.8", false),
        sig("c", "0.3", false),
        sig("d", "0.6", true),
      ],
    });
    const c = card.calibration;
    expect(c).not.toBeNull();
    expect(c?.brier).toBe("0.225000");
    expect(c?.baseRate).toBe("0.500000"); // 2 of 4 happened
    expect(c?.referenceBrier).toBe("0.250000"); // 0.5 x 0.5
    expect(c?.brierSkillScore).toBe("0.100000"); // 1 - 0.225 / 0.25
    expect(c?.expectedCalibrationError).toBe("0.400000"); // (0.1 + 0.8 + 0.3 + 0.4) / 4
    const filled = c?.bins
      .filter((b) => b.count > 0)
      .map((b) => [b.from, b.count, b.meanPredicted, b.observedFrequency, b.gap]);
    expect(filled).toEqual([
      ["0.300000", 1, "0.300000", "0.000000", "-0.300000"],
      ["0.600000", 1, "0.600000", "1.000000", "0.400000"],
      ["0.800000", 1, "0.800000", "0.000000", "-0.800000"],
      ["0.900000", 1, "0.900000", "1.000000", "0.100000"],
    ]);
    expect(c?.bins).toHaveLength(10);
    expect(card.warnings.join(" ")).toMatch(/too thin/);
  });

  it("a forecaster that is exactly calibrated has zero error and no skill over the base rate", () => {
    // ten forecasts of 0.7 and seven of them happen: Brier = (7 x 0.09 + 3 x 0.49) / 10 = 0.21
    const signals = Array.from({ length: 10 }, (_, i) => sig(`s${i}`, "0.7", i < 7));
    const c = buildScorecard({ ...base, trades: [], signals }).calibration;
    expect(c?.brier).toBe("0.210000");
    expect(c?.referenceBrier).toBe("0.210000"); // 0.7 x 0.3
    expect(c?.brierSkillScore).toBe("0.000000");
    expect(c?.expectedCalibrationError).toBe("0.000000");
    expect(c?.bins[7]).toMatchObject({
      count: 10,
      meanPredicted: "0.700000",
      observedFrequency: "0.700000",
      gap: "0.000000",
    });
  });

  it("puts 0 in the first bin and 1 in the last, and honours the bin count", () => {
    const c = buildScorecard({
      ...base,
      trades: [],
      signals: [sig("a", "0", false), sig("b", "1", true), sig("c", "0.5", true)],
      options: { calibrationBins: 4 },
    }).calibration;
    expect(c?.bins.map((b) => b.count)).toEqual([1, 0, 1, 1]); // 0.5 is the lower edge of bin 2
    expect(c?.bins[3]).toMatchObject({ from: "0.750000", to: "1.000000" });
    expect(c?.brier).toBe("0.083333"); // (0 + 0 + 0.25) / 3
  });

  it("has no skill score when only one thing ever happened", () => {
    const c = buildScorecard({
      ...base,
      trades: [],
      signals: [sig("a", "0.9", true), sig("b", "0.8", true)],
    }).calibration;
    expect(c?.referenceBrier).toBe("0.000000");
    expect(c?.brierSkillScore).toBeNull();
    expect(c?.brier).toBe("0.025000"); // (0.01 + 0.04) / 2
  });

  it("refuses probabilities that are not probabilities: this is model output", () => {
    for (const probability of ["1.5", "-0.1", "0.1234567891", "abc", "", "1e-1", ".5", "0.5 "]) {
      expect(
        () => buildScorecard({ ...base, trades: [], signals: [sig("a", probability, true)] }),
        probability,
      ).toThrow(/signals\.0/);
    }
    expect(() =>
      buildScorecard({ ...base, trades: [], signals: [{ id: "a", probability: "0.5" }] }),
    ).toThrow();
    expect(() =>
      buildScorecard({
        ...base,
        trades: [],
        signals: [{ id: "a", probability: "0.5", outcome: true, extra: 1 }],
      }),
    ).toThrow();
    expect(() => buildScorecard({ ...base, trades: [], signals: [42] })).toThrow();
  });

  it("is absent without signals", () => {
    expect(buildScorecard({ ...base, trades: [] }).calibration).toBeNull();
    expect(buildScorecard({ ...base, trades: [], signals: [] }).calibration).toBeNull();
  });
});

describe("edge cases and warnings", () => {
  it("an empty scorecard has no ratios and says so", () => {
    const card = buildScorecard({ ...base, trades: [] });
    expect(card).toMatchObject({
      hitRate: null,
      expectedValuePerTrade: null,
      averageWin: null,
      averageLoss: null,
      payoffRatio: null,
      profitFactor: null,
      asOf: null,
      finalEquity: "100000",
    });
    expect(card.warnings.join(" ")).toMatch(/no closed trades/);
  });

  it("only wins: the profit factor is undefined, not infinite", () => {
    const card = buildScorecard({ ...base, trades: [mkTrade("a", "2024-03-01", 100n)] });
    expect(card.profitFactor).toBeNull();
    expect(card.payoffRatio).toBeNull();
    expect(card.hitRate).toBe("1.000000");
    expect(card.warnings.join(" ")).toMatch(/no losing trade/);
  });

  it("only losses: the profit factor is zero", () => {
    const card = buildScorecard({ ...base, trades: [mkTrade("a", "2024-03-01", -100n)] });
    expect(card.profitFactor).toBe("0.0000");
    expect(card.hitRate).toBe("0.000000");
  });

  it("warns below 30 trades and not at 30", () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => mkTrade(`t${i}`, "2024-03-01", i % 2 === 0 ? 10n : -5n));
    expect(buildScorecard({ ...base, trades: many(29) }).warnings.join(" ")).toMatch(
      /Only 29 closed trades/,
    );
    expect(buildScorecard({ ...base, trades: many(30) }).warnings.join(" ")).not.toMatch(
      /closed trades \(fewer/,
    );
  });

  it("the scorecard of a day ignores everything after that day", () => {
    const all = tenTrades();
    const asOf = buildScorecard({ ...base, trades: all, options: { asOfDay: "2024-03-05" } });
    const first5 = buildScorecard({ ...base, trades: all.slice(0, 5) });
    expect(asOf.trades.count).toBe(5);
    expect(asOf.costs.netPnl).toBe("500"); // 500 - 200 + 300 - 100 + 0
    expect(asOf.asOf).toBe("2024-03-05");
    expect(asOf).toEqual(first5);
  });

  it("rejects bad inputs instead of guessing", () => {
    expect(() => buildScorecard({ ...base, initialEquity: 0n, trades: [] })).toThrow(/positive/);
    expect(() => buildScorecard({ ...base, currencyScale: 19, trades: [] })).toThrow(
      /currencyScale/,
    );
    expect(() => buildScorecard({ ...base, currency: "usd", trades: [] })).toThrow(/currency/);
    expect(() => buildScorecard({ ...base, trades: [], options: { calibrationBins: 1 } })).toThrow(
      /calibrationBins/,
    );
    expect(() =>
      buildScorecard({ ...base, trades: [], options: { asOfDay: "yesterday" } }),
    ).toThrow(/asOfDay/);
  });
});

describe("output is deterministic", () => {
  const signals = [
    { id: "a", probability: "0.9", outcome: true },
    { id: "b", probability: "0.4", outcome: false },
  ];

  it("gives the same JSON and Markdown whatever order the trades arrive in", () => {
    const trades = tenTrades();
    const a = buildScorecard({ ...base, trades, signals });
    const b = buildScorecard({
      ...base,
      trades: [...trades].reverse(),
      signals: [...signals].reverse(),
    });
    expect(renderScorecardJson(a)).toBe(renderScorecardJson(b));
    expect(renderScorecardMarkdown(a)).toBe(renderScorecardMarkdown(b));
  });

  it("JSON has sorted keys, money as strings and no bigint, NaN or Infinity", () => {
    const text = renderScorecardJson(buildScorecard({ ...base, trades: tenTrades(), signals }));
    expect(text.endsWith("\n")).toBe(true);
    expect(() => JSON.parse(text)).not.toThrow();
    expect(text).not.toMatch(/NaN|Infinity/);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const keys = Object.keys(parsed);
    expect(keys).toEqual([...keys].sort());
    expect(typeof parsed["initialEquity"]).toBe("string");
  });

  it("Markdown has no clock, states what it is, and matches the reviewed file", async () => {
    const md = renderScorecardMarkdown(buildScorecard({ ...base, trades: tenTrades(), signals }));
    expect(md).toMatch(/modelled, not observed/);
    expect(md).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/); // no timestamps
    await expect(md).toMatchFileSnapshot("./golden/scorecard.md.golden");
  });

  it("lists only the most recent days in Markdown but all of them in JSON", () => {
    const card = buildScorecard({ ...base, trades: tenTrades() });
    expect(card.daily).toHaveLength(10);
    const md = renderScorecardMarkdown(card, { days: 3 });
    expect(md).toContain("last 3 of 10 days");
    expect(md).toContain("2024-03-10");
    expect(md).not.toContain("| 2024-03-01 |");
  });
});
