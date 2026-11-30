/** HV-032: pricing table as data, integer money math, spend ledger and burn-rate projection. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  PriceEntry,
  PricingTable,
  SpendLedger,
  UnknownModelPriceError,
  ZERO_USAGE,
  addUsage,
  checkMonthlyBudget,
  monthBounds,
  monthKey,
  projectMonthEnd,
  type PricingData,
} from "../src/index";
import pricingJson from "../src/cost/pricing.json";

const entry = (over: Partial<PriceEntry> = {}): PriceEntry => ({
  provider: "p",
  model: "m",
  inputPerMTok: 3_000_000,
  outputPerMTok: 15_000_000,
  cacheReadPerMTok: 300_000,
  cacheWritePerMTok: 3_750_000,
  source: "test",
  asOf: "2026-11-30",
  verify: true,
  ...over,
});
const table = (...e: PriceEntry[]) =>
  new PricingTable({ currency: "USD", unit: "micro-dollars per million tokens", prices: e });
const usage = (u: Partial<typeof ZERO_USAGE> = {}) => ({ ...ZERO_USAGE, ...u });

describe("the shipped pricing table", () => {
  const data = pricingJson as PricingData;

  it("is data: every price has a source, an as-of date and is flagged for verification", () => {
    expect(data.prices.length).toBeGreaterThan(0);
    for (const p of data.prices) {
      expect(PriceEntry.safeParse(p).success, `${p.provider}/${p.model}`).toBe(true);
      // A provider's page for real providers; "local: ..." for the zero-cost scripted model.
      expect(p.source, `${p.provider}/${p.model}`).toMatch(/^(https?:\/\/|local: )/);
      expect(p.asOf, `${p.provider}/${p.model}`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      // True until a human has checked the number against the provider's page.
      expect(p.verify, `${p.provider}/${p.model}`).toBe(true);
    }
  });

  it("says in the file itself that prices must be verified", () => {
    expect(data.notes).toMatch(/verified/i);
  });

  it("has integer micro-dollar prices and no duplicates", () => {
    const keys = new Set<string>();
    for (const p of data.prices) {
      for (const n of [p.inputPerMTok, p.outputPerMTok, p.cacheReadPerMTok, p.cacheWritePerMTok])
        expect(Number.isSafeInteger(n) && n >= 0).toBe(true);
      const k = `${p.provider}/${p.model}`;
      expect(keys.has(k)).toBe(false);
      keys.add(k);
    }
  });

  it("loads as the default table and prices a known model", () => {
    const t = PricingTable.default();
    const first = data.prices[0]!;
    expect(t.has(first.provider, first.model)).toBe(true);
    expect(t.price(first.provider, first.model, usage({ inputTokens: 1_000_000 }))).toBe(
      first.inputPerMTok,
    );
  });
});

describe("pricing a usage record", () => {
  it("is exact in micro-dollars for each token class", () => {
    const t = table(entry());
    expect(t.price("p", "m", usage({ inputTokens: 1_000_000 }))).toBe(3_000_000);
    expect(t.price("p", "m", usage({ outputTokens: 2_000_000 }))).toBe(30_000_000);
    expect(t.price("p", "m", usage({ cacheReadTokens: 1_000_000 }))).toBe(300_000);
    expect(t.price("p", "m", usage({ cacheWriteTokens: 1_000_000 }))).toBe(3_750_000);
    expect(t.price("p", "m", usage({ inputTokens: 1000, outputTokens: 500 }))).toBe(3000 + 7500);
  });

  it("is zero for no usage", () => {
    expect(table(entry()).price("p", "m", ZERO_USAGE)).toBe(0);
  });

  it("rounds up, so a budget check is never optimistic", () => {
    const t = table(entry({ inputPerMTok: 3_000_000 }));
    expect(t.price("p", "m", usage({ inputTokens: 1 }))).toBe(3); // 3 micro-dollars per token
    const cheap = table(entry({ inputPerMTok: 1 }));
    expect(cheap.price("p", "m", usage({ inputTokens: 1 }))).toBe(1); // 1e-6 rounds up to 1
    expect(cheap.price("p", "m", usage({ inputTokens: 1_000_000 }))).toBe(1);
    expect(cheap.price("p", "m", usage({ inputTokens: 1_000_001 }))).toBe(2);
  });

  it("is exact where floating point would drift", () => {
    // 0.1 + 0.2 style traps: 9_007_199_254_740_993 tokens at 1 micro-dollar per M is not representable in a float.
    const t = table(entry({ inputPerMTok: 1_000_000 }));
    expect(t.price("p", "m", usage({ inputTokens: 123_456_789_012 }))).toBe(123_456_789_012);
  });

  it("throws rather than return an unsafe integer", () => {
    const t = table(entry({ inputPerMTok: 9_000_000_000_000_000 }));
    expect(() => t.price("p", "m", usage({ inputTokens: 9_000_000_000_000_000 }))).toThrow(
      RangeError,
    );
  });

  it("fails loudly for a model with no price, naming it", () => {
    const t = table(entry());
    expect(() => t.price("p", "other", ZERO_USAGE)).toThrow(UnknownModelPriceError);
    expect(() => t.price("other", "m", ZERO_USAGE)).toThrow(/no price for other\/m/);
    expect(() => t.entry("p", "nope")).toThrow(UnknownModelPriceError);
    expect(t.has("p", "nope")).toBe(false);
    const e = (() => {
      try {
        t.price("x", "y", ZERO_USAGE);
      } catch (x) {
        return x as UnknownModelPriceError;
      }
    })();
    expect(e).toMatchObject({ provider: "x", model: "y" });
  });

  it("rejects prices that are not non-negative integers, and duplicate entries", () => {
    expect(() => table(entry({ inputPerMTok: 1.5 }))).toThrow();
    expect(() => table(entry({ outputPerMTok: -1 }))).toThrow();
    expect(() => table(entry({ asOf: "yesterday" }))).toThrow();
    expect(() => table(entry({ source: undefined as unknown as string }))).toThrow();
    expect(() => table(entry(), entry())).toThrow(/duplicate/);
  });

  it("can be extended or overridden without mutating the original", () => {
    const base = table(entry());
    const next = base.with([
      entry({ model: "self-hosted", inputPerMTok: 0, outputPerMTok: 0 }),
      entry({ inputPerMTok: 1_000_000 }),
    ]);
    expect(next.price("p", "self-hosted", usage({ inputTokens: 1e9 }))).toBe(0);
    expect(next.price("p", "m", usage({ inputTokens: 1_000_000 }))).toBe(1_000_000);
    expect(base.has("p", "self-hosted")).toBe(false);
    expect(base.price("p", "m", usage({ inputTokens: 1_000_000 }))).toBe(3_000_000);
    expect(
      next
        .entries()
        .map((e) => e.model)
        .sort(),
    ).toEqual(["m", "self-hosted"]);
  });

  it("always returns a safe integer equal to the exact ceiling (property)", () => {
    const tok = fc.integer({ min: 0, max: 5_000_000_000 });
    const price = fc.integer({ min: 0, max: 500_000_000 });
    fc.assert(
      fc.property(
        tok,
        tok,
        tok,
        tok,
        price,
        price,
        price,
        price,
        (i, o, cr, cw, pi, po, pcr, pcw) => {
          const t = table(
            entry({
              inputPerMTok: pi,
              outputPerMTok: po,
              cacheReadPerMTok: pcr,
              cacheWritePerMTok: pcw,
            }),
          );
          const got = t.price(
            "p",
            "m",
            usage({ inputTokens: i, outputTokens: o, cacheReadTokens: cr, cacheWriteTokens: cw }),
          );
          const exact =
            BigInt(i) * BigInt(pi) +
            BigInt(o) * BigInt(po) +
            BigInt(cr) * BigInt(pcr) +
            BigInt(cw) * BigInt(pcw);
          const want = (exact + 999_999n) / 1_000_000n;
          expect(Number.isSafeInteger(got)).toBe(true);
          expect(BigInt(got)).toBe(want);
        },
      ),
      { numRuns: 300, seed: 32 },
    );
  });

  it("never gets cheaper when usage grows (property)", () => {
    const t = table(entry());
    fc.assert(
      fc.property(fc.nat(1e9), fc.nat(1e9), fc.nat(1e6), (a, b, extra) => {
        expect(
          t.price("p", "m", usage({ inputTokens: a + extra, outputTokens: b })),
        ).toBeGreaterThanOrEqual(t.price("p", "m", usage({ inputTokens: a, outputTokens: b })));
      }),
      { seed: 33 },
    );
  });

  it("adds usage records field by field", () => {
    expect(
      addUsage(
        usage({ inputTokens: 1, cacheWriteTokens: 4 }),
        usage({ inputTokens: 2, outputTokens: 3 }),
      ),
    ).toEqual({
      inputTokens: 3,
      outputTokens: 3,
      cacheReadTokens: 0,
      cacheWriteTokens: 4,
    });
  });
});

describe("SpendLedger", () => {
  const at = (iso: string) => new Date(iso);
  const rec = (l: SpendLedger, o: Partial<Parameters<SpendLedger["record"]>[0]> = {}) =>
    l.record({
      runId: "r1",
      employeeId: "e1",
      at: at("2026-11-10T00:00:00Z"),
      usdMicros: 100,
      ...o,
    });

  it("totals per run, employee, department and month", () => {
    const l = new SpendLedger();
    rec(l, { departmentId: "eng" });
    rec(l, { runId: "r2", departmentId: "eng", usdMicros: 50 });
    rec(l, { runId: "r3", employeeId: "e2", departmentId: "ops", usdMicros: 7 });
    expect(l.byRun("r1")).toBe(100);
    expect(l.byRun("missing")).toBe(0);
    expect(l.byEmployee("e1")).toBe(150);
    expect(l.byEmployee("e2")).toBe(7);
    expect(l.byDepartment("eng")).toBe(150);
    expect(l.byDepartment("ops")).toBe(7);
    expect(l.byMonth("2026-11")).toBe(157);
  });

  it("buckets months in UTC, whatever the host timezone", () => {
    const l = new SpendLedger();
    rec(l, { at: at("2026-11-30T23:59:59.999Z"), usdMicros: 1 });
    rec(l, { at: at("2026-12-01T00:00:00.000Z"), usdMicros: 2 });
    expect(l.byMonth("2026-11")).toBe(1);
    expect(l.byMonth("2026-12")).toBe(2);
    expect(l.byEmployee("e1", "2026-12")).toBe(2);
    expect(l.byEmployee("e1", "2026-11")).toBe(1);
    expect(monthKey(at("2026-12-01T00:00:00Z"))).toBe("2026-12");
  });

  it("refuses amounts that are not non-negative safe integers", () => {
    const l = new SpendLedger();
    for (const bad of [-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
      expect(() => rec(l, { usdMicros: bad })).toThrow(RangeError);
    expect(l.byRun("r1")).toBe(0);
  });

  it("refuses a total that would leave the safe integer range", () => {
    const l = new SpendLedger();
    rec(l, { usdMicros: Number.MAX_SAFE_INTEGER });
    expect(() => rec(l, { usdMicros: 1 })).toThrow(RangeError);
  });
});

describe("burn rate", () => {
  it("projects month-end spend linearly in integer math, rounded up", () => {
    const halfway = new Date("2026-11-16T00:00:00Z"); // 15 of 30 days
    expect(projectMonthEnd(1_000_000, halfway)).toBe(2_000_000);
    expect(projectMonthEnd(1, halfway)).toBe(2);
    const day10 = new Date("2026-11-11T00:00:00Z"); // 10 of 30 days
    expect(projectMonthEnd(1000, day10)).toBe(3000);
    const odd = new Date("2026-11-08T00:00:00Z"); // 7 of 30 days: 100 * 30 / 7 = 428.57 -> 429
    expect(projectMonthEnd(100, odd)).toBe(429);
  });

  it("does not divide by almost nothing at the start of a month", () => {
    expect(projectMonthEnd(500, new Date("2026-11-01T00:10:00Z"))).toBe(500);
    expect(projectMonthEnd(500, new Date("2026-11-01T00:00:00Z"))).toBe(500);
  });

  it("knows month lengths, including a leap February", () => {
    const len = (iso: string) => {
      const b = monthBounds(new Date(iso));
      return (b.end.getTime() - b.start.getTime()) / 86_400_000;
    };
    expect(len("2028-02-10T00:00:00Z")).toBe(29);
    expect(len("2027-02-10T00:00:00Z")).toBe(28);
    expect(len("2026-12-31T23:00:00Z")).toBe(31);
  });

  it("feeds budget checks: over cap, will exceed, remaining", () => {
    const now = new Date("2026-11-16T00:00:00Z");
    expect(checkMonthlyBudget(400, 1000, now)).toEqual({
      spentMicros: 400,
      projectedMicros: 800,
      capMicros: 1000,
      overCap: false,
      willExceed: false,
      remainingMicros: 600,
    });
    expect(checkMonthlyBudget(600, 1000, now)).toMatchObject({
      projectedMicros: 1200,
      willExceed: true,
      overCap: false,
    });
    expect(checkMonthlyBudget(1000, 1000, now)).toMatchObject({
      overCap: true,
      remainingMicros: 0,
    });
    expect(checkMonthlyBudget(1500, 1000, now)).toMatchObject({
      overCap: true,
      remainingMicros: 0,
    });
  });

  it("rejects non-integer inputs", () => {
    expect(() => projectMonthEnd(1.5, new Date())).toThrow(RangeError);
    expect(() => checkMonthlyBudget(1, -5, new Date())).toThrow(RangeError);
  });
});
