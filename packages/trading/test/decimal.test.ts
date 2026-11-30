import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  BPS_DENOM,
  applyBps,
  canonicalTimestamp,
  divRound,
  formatMoney,
  formatUnits,
  parseBps,
  parseDecimal,
  parseMinorUnits,
  resolveInstrument,
  toUnits,
} from "../src/index";

describe("decimal strings", () => {
  it("parses plain decimals exactly and drops trailing zeros from the scale", () => {
    expect(parseDecimal("123.4500")).toEqual({ units: 12345n, scale: 2 });
    expect(parseDecimal("-0.5")).toEqual({ units: -5n, scale: 1 });
    expect(parseDecimal("0")).toEqual({ units: 0n, scale: 0 });
    expect(parseDecimal("100")).toEqual({ units: 100n, scale: 0 });
  });

  it.each([
    "",
    "1e3",
    "+1",
    " 1",
    "1 ",
    ".5",
    "5.",
    "01",
    "1,5",
    "NaN",
    "Infinity",
    "0x10",
    "1.2.3",
    "--1",
  ])("rejects %j", (bad) => expect(() => parseDecimal(bad)).toThrow());

  it("refuses non-strings and absurd lengths", () => {
    expect(() => parseDecimal(12 as unknown as string)).toThrow();
    expect(() => parseDecimal("1".repeat(200))).toThrow();
    expect(() => parseDecimal(`0.${"1".repeat(40)}`)).toThrow(/decimals/);
  });

  it("toUnits expresses at a fixed scale and refuses to drop a digit", () => {
    expect(toUnits("1.5", 4)).toBe(15000n);
    expect(toUnits("1.50", 1)).toBe(15n);
    expect(() => toUnits("1.55", 1)).toThrow(/decimal places/);
  });

  it("formats exactly and round-trips (property)", () => {
    expect(formatUnits(12345n, 2)).toBe("123.45");
    expect(formatUnits(5n, 3)).toBe("0.005");
    expect(formatUnits(-5n, 3)).toBe("-0.005");
    expect(formatUnits(7n, 0)).toBe("7");
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 30n), max: 10n ** 30n }),
        fc.integer({ min: 0, max: 18 }),
        (u, scale) => {
          expect(toUnits(formatUnits(u, scale), scale)).toBe(u);
        },
      ),
    );
  });

  it("formats money without locale surprises", () => {
    expect(formatMoney(123456789n, 2, "USD")).toBe("1,234,567.89 USD");
    expect(formatMoney(-5n, 2, "USD")).toBe("-0.05 USD");
    expect(formatMoney(100n, 0, "JPY")).toBe("100 JPY");
  });

  it("minor units are plain integer strings", () => {
    expect(parseMinorUnits("0")).toBe(0n);
    expect(parseMinorUnits("-12")).toBe(-12n);
    for (const bad of ["1.0", "01", "", "1e3", "abc"]) expect(() => parseMinorUnits(bad)).toThrow();
  });
});

describe("rounding", () => {
  it.each([
    [7n, 2n, "floor", 3n],
    [7n, 2n, "ceil", 4n],
    [7n, 2n, "half-away", 4n],
    [-7n, 2n, "floor", -4n],
    [-7n, 2n, "ceil", -3n],
    [-7n, 2n, "half-away", -4n],
    [5n, 3n, "half-away", 2n],
    [4n, 3n, "half-away", 1n],
    [6n, 3n, "ceil", 2n],
  ] as const)("%s / %s %s = %s", (n, d, mode, want) => expect(divRound(n, d, mode)).toBe(want));

  it("refuses a non-positive divisor", () => expect(() => divRound(1n, 0n, "floor")).toThrow());

  it("floor <= half-away <= ceil for any inputs (property)", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 20n), max: 10n ** 20n }),
        fc.bigInt({ min: 1n, max: 10n ** 10n }),
        (n, d) => {
          const f = divRound(n, d, "floor");
          const h = divRound(n, d, "half-away");
          const c = divRound(n, d, "ceil");
          expect(f <= h && h <= c && c - f <= 1n).toBe(true);
        },
      ),
    );
  });
});

describe("basis points", () => {
  it("parses numbers and strings with up to four decimals", () => {
    expect(parseBps(1.5)).toBe(15_000n);
    expect(parseBps("0.35")).toBe(3_500n);
    expect(parseBps(0)).toBe(0n);
    expect(applyBps(100_000n, parseBps(5), "ceil")).toBe(50n);
    expect(BPS_DENOM).toBe(100_000_000n);
  });

  it("rejects negatives, non-finite numbers and too many decimals", () => {
    for (const bad of [-1, Number.NaN, Infinity, 0.00001, "-1", "0.00001", "abc"]) {
      expect(() => parseBps(bad as number)).toThrow();
    }
  });
});

describe("instruments", () => {
  it("normalizes tick and lot and rejects nonsense", () => {
    const i = resolveInstrument({ symbol: "ES", tickSize: "0.25", lotSize: "1", currency: "USD" });
    expect(i).toMatchObject({ priceScale: 2, tickUnits: 25n, qtyScale: 0, lotUnits: 1n });
    const wide = resolveInstrument({
      symbol: "X",
      tickSize: "0.01",
      lotSize: "100",
      currency: "USD",
      priceDecimals: 4,
    });
    expect(wide).toMatchObject({ priceScale: 4, tickUnits: 100n, lotUnits: 100n });
    for (const bad of [
      { symbol: "x", tickSize: "0.01", lotSize: "1", currency: "USD" },
      { symbol: "X", tickSize: "0", lotSize: "1", currency: "USD" },
      { symbol: "X", tickSize: "-1", lotSize: "1", currency: "USD" },
      { symbol: "X", tickSize: "0.01", lotSize: "1", currency: "usd" },
      { symbol: "X", tickSize: "0.01", lotSize: "1", currency: "USD", extra: 1 },
    ]) {
      expect(() => resolveInstrument(bad)).toThrow();
    }
  });
});

describe("timestamps", () => {
  it("canonicalizes dates and offsets to UTC", () => {
    expect(canonicalTimestamp("2024-01-02")).toBe("2024-01-02T00:00:00.000Z");
    expect(canonicalTimestamp("2024-01-02T09:30:00Z")).toBe("2024-01-02T09:30:00.000Z");
    expect(canonicalTimestamp("2024-01-02 09:30:00Z")).toBe("2024-01-02T09:30:00.000Z");
    expect(canonicalTimestamp("2024-01-02T09:30:00-05:00")).toBe("2024-01-02T14:30:00.000Z");
    expect(canonicalTimestamp("2024-01-02T09:30:00.5+0100")).toBe("2024-01-02T08:30:00.500Z");
  });

  it.each([
    "2024-02-30",
    "2024-13-01",
    "yesterday",
    "2024-01-02T09:30:00",
    "2024-01-02T25:00:00Z",
    "",
    "1704187800",
  ])("rejects %j", (bad) => expect(() => canonicalTimestamp(bad)).toThrow());
});
