import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CURRENCY_SCALES,
  LedgerError,
  allocate,
  formatDecimal,
  formatMoney,
  fromMinor,
  isValidDate,
  isValidPeriod,
  money,
  mulDiv,
  nextPeriod,
  parseDecimal,
  periodEnd,
  prevPeriod,
  toMinor,
} from "../src/index";

const rejects = (fn: () => unknown, code = "INVALID_INPUT"): void => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(LedgerError);
    expect((e as LedgerError).code).toBe(code);
    return;
  }
  throw new Error("expected the call to throw");
};

describe("parseDecimal / formatDecimal", () => {
  it("parses plain decimals at the given scale", () => {
    expect(parseDecimal("12.34", 2)).toBe(1234n);
    expect(parseDecimal("12.3", 2)).toBe(1230n);
    expect(parseDecimal("12", 2)).toBe(1200n);
    expect(parseDecimal("0.05", 2)).toBe(5n);
    expect(parseDecimal("-0.05", 2)).toBe(-5n);
    expect(parseDecimal("1000", 0)).toBe(1000n);
    expect(parseDecimal("0.000000000000000001", 18)).toBe(1n);
    expect(parseDecimal("1.234", 3)).toBe(1234n);
  });

  it("rejects excess precision, even when the extra digits are zeros", () => {
    rejects(() => parseDecimal("12.345", 2));
    rejects(() => parseDecimal("12.340", 2));
    rejects(() => parseDecimal("1000.0", 0));
    rejects(() => parseDecimal("0.1", 0));
  });

  it.each([
    "",
    " 1.00",
    "1.00 ",
    "+1.00",
    "1e3",
    "1,000.00",
    ".5",
    "5.",
    "007",
    "00.5",
    "-",
    "--1",
    "1.2.3",
    "NaN",
    "Infinity",
    "0x10",
    "-0",
    "-0.00",
    "１２.３４",
  ])("rejects %j", (bad) => {
    rejects(() => parseDecimal(bad, 2));
  });

  it("rejects absurdly long input and bad scales", () => {
    rejects(() => parseDecimal("1".repeat(200), 2));
    rejects(() => parseDecimal("1.00", 37));
    rejects(() => parseDecimal("1.00", -1));
    rejects(() => parseDecimal("1.00", 1.5));
  });

  it("formats with the right padding and sign", () => {
    expect(formatDecimal(1234n, 2)).toBe("12.34");
    expect(formatDecimal(5n, 2)).toBe("0.05");
    expect(formatDecimal(-5n, 2)).toBe("-0.05");
    expect(formatDecimal(0n, 2)).toBe("0.00");
    expect(formatDecimal(0n, 0)).toBe("0");
    expect(formatDecimal(1234n, 0)).toBe("1234");
    expect(formatDecimal(1n, 18)).toBe("0.000000000000000001");
    expect(formatDecimal(123456789n, 2, { group: true })).toBe("1,234,567.89");
    expect(formatDecimal(-100000n, 2, { group: true })).toBe("-1,000.00");
    expect(formatDecimal(999n, 2, { group: true })).toBe("9.99");
  });

  it("round-trips for any bigint and scale", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 40n), max: 10n ** 40n }),
        fc.integer({ min: 0, max: 36 }),
        (n, scale) => {
          const text = formatDecimal(n, scale);
          expect(parseDecimal(text, scale)).toBe(n);
          // never negative zero, never exponent, exactly `scale` decimals
          expect(text).not.toMatch(/^-0(\.0+)?$/);
          expect(text).toMatch(/^-?\d+(\.\d+)?$/);
          if (scale > 0) expect(text.split(".")[1]?.length).toBe(scale);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("parse then format returns the canonical text", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 8 }),
        fc.bigInt({ min: 0n, max: 10n ** 20n }),
        fc.boolean(),
        (scale, n, neg) => {
          const minor = neg && n !== 0n ? -n : n;
          const canonical = formatDecimal(minor, scale);
          expect(formatDecimal(parseDecimal(canonical, scale), scale)).toBe(canonical);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("Money boundary", () => {
  it("converts to and from the schema Money", () => {
    const m = fromMinor(1234n, "USD", 2);
    expect(m).toEqual({ amountMinor: "1234", currency: "USD", scale: 2 });
    expect(toMinor(m)).toBe(1234n);
    expect(toMinor(fromMinor(-5n, "EUR", 2))).toBe(-5n);
    expect(toMinor({ amountMinor: "1000000000000000000", currency: "ETH", scale: 18 })).toBe(
      10n ** 18n,
    );
  });

  it("rejects values that are not Money", () => {
    rejects(() => toMinor({ amountMinor: "1.5", currency: "USD", scale: 2 }));
    rejects(() => toMinor({ amountMinor: "12", currency: "usd", scale: 2 }));
    rejects(() => toMinor({ amountMinor: "1".repeat(200), currency: "USD", scale: 2 }));
    rejects(() => toMinor({ amountMinor: "12", currency: "USD", scale: 99 }));
    rejects(() => fromMinor(1n, "usd", 2));
    rejects(() => fromMinor(1n, "USD", 40));
  });

  it("formats readable money", () => {
    expect(formatMoney(fromMinor(123450n, "USD", 2))).toBe("1234.50 USD");
    expect(formatMoney(fromMinor(-123450n, "USD", 2), { group: true })).toBe("-1,234.50 USD");
    expect(formatMoney(fromMinor(1500n, "JPY", 0))).toBe("1500 JPY");
  });

  it("builds Money from a decimal using the default scale table", () => {
    expect(money("12.34", "USD")).toEqual({ amountMinor: "1234", currency: "USD", scale: 2 });
    expect(money("500", "JPY")).toEqual({ amountMinor: "500", currency: "JPY", scale: 0 });
    expect(money("1.5", "ETH")).toEqual({
      amountMinor: "1500000000000000000",
      currency: "ETH",
      scale: 18,
    });
    expect(money("1.2345", "XTS", 4).amountMinor).toBe("12345");
    rejects(() => money("1.00", "XTS"), "UNKNOWN_CURRENCY");
    rejects(() => money("1.234", "USD"));
    expect(DEFAULT_CURRENCY_SCALES.KWD).toBe(3);
  });
});

describe("mulDiv", () => {
  it("rounds half away from zero by default", () => {
    expect(mulDiv(1050n, 2000n, 10000n)).toBe(210n);
    expect(mulDiv(5n, 1n, 2n)).toBe(3n);
    expect(mulDiv(-5n, 1n, 2n)).toBe(-3n);
    expect(mulDiv(4n, 1n, 3n)).toBe(1n);
    expect(mulDiv(5n, 1n, 3n)).toBe(2n);
    expect(mulDiv(5n, -1n, 3n)).toBe(-2n);
    expect(mulDiv(5n, -1n, -3n)).toBe(2n);
  });

  it("supports banker's rounding, floor and ceiling", () => {
    expect(mulDiv(5n, 1n, 2n, "half-even")).toBe(2n);
    expect(mulDiv(7n, 1n, 2n, "half-even")).toBe(4n);
    expect(mulDiv(-5n, 1n, 2n, "half-even")).toBe(-2n);
    expect(mulDiv(7n, 1n, 3n, "down")).toBe(2n);
    expect(mulDiv(-7n, 1n, 3n, "down")).toBe(-2n);
    expect(mulDiv(7n, 1n, 3n, "up")).toBe(3n);
    expect(mulDiv(-7n, 1n, 3n, "up")).toBe(-3n);
    expect(mulDiv(6n, 1n, 3n, "up")).toBe(2n);
  });

  it("refuses to divide by zero", () => {
    rejects(() => mulDiv(1n, 1n, 0n));
  });

  it("is within one unit of the exact quotient", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 20n), max: 10n ** 20n }),
        fc.bigInt({ min: -10000n, max: 10000n }),
        fc.bigInt({ min: 1n, max: 10000n }),
        fc.constantFrom("half-up", "half-even", "down", "up"),
        (v, n, d, mode) => {
          const r = mulDiv(v, n, d, mode);
          const exactNum = v * n;
          // |r*d - v*n| < d, i.e. r is the floor or the ceiling of the exact quotient
          const diff = r * d - exactNum;
          expect(diff < d && diff > -d).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("allocate", () => {
  it("splits so the parts add up exactly", () => {
    expect(allocate(100n, [1n, 1n, 1n])).toEqual([34n, 33n, 33n]);
    expect(allocate(100n, [50n, 30n, 20n])).toEqual([50n, 30n, 20n]);
    expect(allocate(1n, [1n, 1n])).toEqual([1n, 0n]);
    expect(allocate(-100n, [1n, 1n, 1n])).toEqual([-34n, -33n, -33n]);
    expect(allocate(0n, [3n, 1n])).toEqual([0n, 0n]);
    expect(allocate(10n, [0n, 5n])).toEqual([0n, 10n]);
  });

  it("rejects empty, negative and all-zero weights", () => {
    rejects(() => allocate(10n, []));
    rejects(() => allocate(10n, [1n, -1n]));
    rejects(() => allocate(10n, [0n, 0n]));
  });

  it("property: parts sum to the total and stay within one unit of the exact share", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 18n), max: 10n ** 18n }),
        fc.array(fc.bigInt({ min: 0n, max: 1000n }), { minLength: 1, maxLength: 12 }),
        (total, weights) => {
          fc.pre(weights.some((w) => w > 0n));
          const parts = allocate(total, weights);
          expect(parts.reduce((a, b) => a + b, 0n)).toBe(total);
          const sum = weights.reduce((a, b) => a + b, 0n);
          parts.forEach((p, i) => {
            const w = weights[i] ?? 0n;
            // exact share is total*w/sum; the part differs from it by less than one unit
            const diff = p * sum - total * w;
            expect(diff < sum && diff > -sum).toBe(true);
            if (w === 0n) expect(p).toBe(0n);
          });
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("dates", () => {
  it("accepts only real calendar dates", () => {
    for (const ok of ["2026-10-31", "2024-02-29", "2000-02-29", "1900-01-01", "2999-12-31"]) {
      expect(isValidDate(ok)).toBe(true);
    }
    for (const bad of [
      "2026-02-29",
      "1900-02-29",
      "2026-13-01",
      "2026-00-10",
      "2026-04-31",
      "2026-4-1",
      "2026-10-31T00:00:00Z",
      "26-10-31",
      "1899-12-31",
      "3000-01-01",
      "",
      " 2026-10-31",
    ]) {
      expect(isValidDate(bad)).toBe(false);
    }
    expect(isValidDate(20261031)).toBe(false);
    expect(isValidDate(undefined)).toBe(false);
  });

  it("handles months", () => {
    expect(isValidPeriod("2026-10")).toBe(true);
    expect(isValidPeriod("2026-13")).toBe(false);
    expect(isValidPeriod("2026-1")).toBe(false);
    expect(isValidPeriod("2026-10-01")).toBe(false);
    expect(periodEnd("2026-02")).toBe("2026-02-28");
    expect(periodEnd("2028-02")).toBe("2028-02-29");
    expect(periodEnd("2026-12")).toBe("2026-12-31");
    expect(nextPeriod("2026-12")).toBe("2027-01");
    expect(nextPeriod("2026-09")).toBe("2026-10");
    expect(prevPeriod("2027-01")).toBe("2026-12");
    expect(prevPeriod("2026-10")).toBe("2026-09");
    expect(() => nextPeriod("2999-12")).toThrow();
    expect(() => prevPeriod("1900-01")).toThrow();
  });
});
