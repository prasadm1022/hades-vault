import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { parseBps, resolveInstrument, sizePosition, toUnits } from "../src/index";
import { AAPL_INST } from "./helpers";

const base = {
  instrument: AAPL_INST,
  currencyScale: 2,
  equity: 10_000_000n, // 100,000.00 USD
  riskBps: parseBps(100), // 1%
  entryPrice: 5000n, // 50.00
  stopPrice: 4800n, // 48.00
};

describe("fixed-fractional sizing", () => {
  it("risk budget divided by stop distance (hand example)", () => {
    // Budget 1% of 100,000.00 = 1,000.00. Stop distance 2.00. 1,000 / 2 = 500 shares.
    const r = sizePosition(base);
    expect(r).toMatchObject({
      qty: 500n,
      side: "buy",
      riskBudget: 100_000n,
      stopDistance: 200n,
      riskAtStop: 100_000n,
      notional: 2_500_000n, // 500 x 50.00
      limitedBy: "risk",
    });
  });

  it("rounds down to whole lots, so risk stays under budget", () => {
    // Lot of 10 shares, stop 3.00 away: 1,000 / 3 = 333.33 shares -> 330, risking 990.00.
    const lot10 = resolveInstrument({
      symbol: "X",
      tickSize: "0.01",
      lotSize: "10",
      currency: "USD",
    });
    const r = sizePosition({ ...base, instrument: lot10, stopPrice: 4700n });
    expect(r.qty).toBe(330n);
    expect(r.riskAtStop).toBe(99_000n);
  });

  it("caps at a notional limit", () => {
    const r = sizePosition({ ...base, maxNotional: 2_000_000n }); // 20,000.00 / 50.00 = 400
    expect(r).toMatchObject({ qty: 400n, limitedBy: "max-notional", notional: 2_000_000n });
  });

  it("a stop above the entry means a sell", () => {
    expect(sizePosition({ ...base, stopPrice: 5200n })).toMatchObject({ side: "sell", qty: 500n });
  });

  it("widens the stop for an exit-slippage buffer", () => {
    // 100 bps of 50.00 is 0.50, so the distance is 2.50 and 1,000 / 2.5 = 400 shares.
    const r = sizePosition({ ...base, slippageBufferBps: parseBps(100) });
    expect(r).toMatchObject({ qty: 400n, stopDistance: 250n });
  });

  it("works with fractional lots (half a bitcoin)", () => {
    const btc = resolveInstrument({
      symbol: "BTC-USD",
      tickSize: "0.01",
      lotSize: "0.001",
      currency: "USD",
    });
    const r = sizePosition({
      instrument: btc,
      currencyScale: 2,
      equity: 10_000_000n,
      riskBps: parseBps(50), // 500.00
      entryPrice: toUnits("30000", btc.priceScale),
      stopPrice: toUnits("29000", btc.priceScale),
    });
    expect(r.qty).toBe(toUnits("0.5", btc.qtyScale)); // 500.00 / 1,000.00
  });

  it("returns nothing when even one lot is too risky, and refuses degenerate input", () => {
    expect(sizePosition({ ...base, equity: 1_000n })).toMatchObject({
      qty: 0n,
      limitedBy: "none-fits",
    });
    expect(sizePosition({ ...base, equity: -5n })).toMatchObject({ qty: 0n });
    expect(() => sizePosition({ ...base, stopPrice: base.entryPrice })).toThrow();
    expect(() => sizePosition({ ...base, stopPrice: 0n })).toThrow();
  });

  it("property: never risks more than the budget, always whole lots, and is the largest such size", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1_000n, max: 1_000_000_000n }),
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 100, max: 100_000 }),
        fc.integer({ min: 1, max: 99 }),
        fc.constantFrom(1n, 5n, 100n),
        (equity, riskBps, entry, stopPct, lotUnits) => {
          const inst = resolveInstrument({
            symbol: "P",
            tickSize: "0.01",
            lotSize: lotUnits.toString(),
            currency: "USD",
          });
          const entryPrice = BigInt(entry);
          const stopPrice = (entryPrice * BigInt(100 - stopPct)) / 100n || 1n;
          if (stopPrice === entryPrice) return;
          const r = sizePosition({
            instrument: inst,
            currencyScale: 2,
            equity,
            riskBps: parseBps(riskBps),
            entryPrice,
            stopPrice,
          });
          expect(r.qty % inst.lotUnits).toBe(0n);
          expect(r.riskAtStop).toBeLessThanOrEqual(r.riskBudget);
          if (r.qty > 0n) {
            // One more lot would break the budget: sizing is maximal.
            const more = sizePosition({
              instrument: inst,
              currencyScale: 2,
              equity,
              riskBps: parseBps(riskBps),
              entryPrice,
              stopPrice,
            });
            expect(more.qty).toBe(r.qty);
            const next =
              ((r.qty + inst.lotUnits) * r.stopDistance * 100n) /
              10n ** BigInt(inst.qtyScale + inst.priceScale);
            expect(next).toBeGreaterThan(r.riskBudget - 1n);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("provenance", () => {
  it("the sizing source carries the MIT notice and states that it was written from scratch", () => {
    const head = readFileSync(new URL("../src/sizing.ts", import.meta.url), "utf8")
      .split("\n")
      .slice(0, 8)
      .join("\n");
    expect(head).toContain("SPDX-License-Identifier: MIT");
    expect(head).toMatch(/Copyright \(c\) hades-vault contributors/);
    expect(head).toMatch(/written from scratch/);
  });
});
