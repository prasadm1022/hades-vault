import { describe, expect, it } from "vitest";
import {
  type NewEntry,
  Ledger,
  accountLedger,
  balanceSheet,
  flattenNodes,
  incomeStatement,
  trialBalance,
} from "../src/index";
import {
  expectCode,
  fakeClock,
  multiCurrencyLedger,
  sampleLedger,
  usd,
  withGhostEntry,
} from "./helpers";

/*
 * Every expected figure below was worked out by hand from the ten sample entries in
 * src/sample.ts (see the comments), not copied from the engine's output.
 */
const sample = sampleLedger;

describe("trial balance (October sample)", () => {
  it("lists every account with a balance on its natural side, in chart order", () => {
    const tb = trialBalance(sample(), { asOf: "2026-10-31" });
    expect(tb.rows.map((r) => [r.code, r.debitMinor, r.creditMinor])).toEqual([
      ["1000", usd(28420), 0n], // 20000 - 2400 + 3600 + 12000 - 600 - 4000 - 180
      ["1100", usd(4800), 0n], // 12000 - 12000 + 4800
      ["2100", 0n, usd(2870)], // credits 2000 + 600 + 800, debits 400 + 100 + 30
      ["2200", 0n, usd(1400)],
      ["3000", 0n, usd(20000)],
      ["4100", 0n, usd(14000)], // 10000 + 4000
      ["4200", 0n, usd(3000)],
      ["5100", usd(2000), 0n],
      ["5200", usd(500), 0n],
      ["5300", usd(150), 0n],
      ["6000", usd(5000), 0n],
      ["6100", usd(400), 0n],
    ]);
    // Debits: 28420 + 4800 + 2000 + 500 + 150 + 5000 + 400 = 41270; the credits add up to the same.
    expect(tb.totals).toEqual([
      {
        currency: "USD",
        scale: 2,
        debitMinor: usd(41270),
        creditMinor: usd(41270),
        balanced: true,
      },
    ]);
    expect(tb.balanced).toBe(true);
    expect(tb.asOf).toBe("2026-10-31");
  });

  it("leaves out accounts with no balance unless asked", () => {
    const l = sample();
    expect(trialBalance(l, { asOf: "2026-10-31" }).rows.some((r) => r.code === "2000")).toBe(false);
    const all = trialBalance(l, { asOf: "2026-10-31", includeZero: true });
    const ap = all.rows.find((r) => r.code === "2000");
    expect(ap).toMatchObject({ accountId: "ap", debitMinor: 0n, creditMinor: 0n });
    // Header accounts are not postable, so they are never rows: revenue and opex are absent.
    expect(all.rows.map((r) => r.code)).not.toContain("4000");
    expect(all.rows.map((r) => r.code)).not.toContain("5000");
    expect(all.rows).toHaveLength(13);
  });

  it("uses only entries on or before the date", () => {
    // Through 15 October: entries 1 to 6. Bank 20000 - 2400 + 3600 + 12000 = 33200; the invoice
    // is paid so receivables are nil; payables 600; VAT credits 2600 less debits 500.
    const tb = trialBalance(sample(), { asOf: "2026-10-15" });
    expect(tb.rows.map((r) => [r.code, r.debitMinor, r.creditMinor])).toEqual([
      ["1000", usd(33200), 0n],
      ["2000", 0n, usd(600)],
      ["2100", 0n, usd(2100)],
      ["3000", 0n, usd(20000)],
      ["4100", 0n, usd(10000)],
      ["4200", 0n, usd(3000)],
      ["5100", usd(2000), 0n],
      ["5200", usd(500), 0n],
    ]);
    expect(tb.totals[0]).toMatchObject({ debitMinor: usd(35700), creditMinor: usd(35700) });
  });

  it("is empty and balanced before the first entry", () => {
    const tb = trialBalance(sample(), { asOf: "2026-09-30" });
    expect(tb.rows).toEqual([]);
    expect(tb.balanced).toBe(true);
    expect(tb.totals).toEqual([
      { currency: "USD", scale: 2, debitMinor: 0n, creditMinor: 0n, balanced: true },
    ]);
  });

  it("is a pure function of the ledger: asking twice gives the same answer", () => {
    const l = sample();
    const head = l.headHash();
    expect(trialBalance(l, { asOf: "2026-10-31" })).toEqual(
      trialBalance(l, { asOf: "2026-10-31" }),
    );
    expect(l.headHash()).toBe(head);
  });

  it("rejects a date that is not a calendar date", () => {
    const l = sample();
    for (const asOf of [
      "2026-10",
      "2026-13-01",
      "2026-02-30",
      "31/10/2026",
      "",
      "2026-10-31T00:00",
    ]) {
      expectCode(() => trialBalance(l, { asOf }), "INVALID_INPUT");
    }
  });
});

describe("income statement (October sample)", () => {
  it("rolls income and expenses up to their headers and nets them", () => {
    const is = incomeStatement(sample(), { from: "2026-10-01", to: "2026-10-31" });
    expect(is.currencies).toHaveLength(1);
    const c = is.currencies[0];
    expect(c).toMatchObject({
      currency: "USD",
      scale: 2,
      totalIncomeMinor: usd(17000), // consulting 14000 + products 3000
      // opex 2000 + 500 + 150 = 2650, salaries 5000, employer tax 400
      totalExpensesMinor: usd(8050),
      netIncomeMinor: usd(8950),
    });
    const flat = (nodes: Parameters<typeof flattenNodes>[0]) =>
      flattenNodes(nodes).map((n) => [n.code, n.level, n.ownMinor, n.totalMinor]);
    expect(flat(c?.income ?? [])).toEqual([
      ["4000", 0, 0n, usd(17000)],
      ["4100", 1, usd(14000), usd(14000)],
      ["4200", 1, usd(3000), usd(3000)],
    ]);
    expect(flat(c?.expenses ?? [])).toEqual([
      ["5000", 0, 0n, usd(2650)],
      ["5100", 1, usd(2000), usd(2000)],
      ["5200", 1, usd(500), usd(500)],
      ["5300", 1, usd(150), usd(150)],
      ["6000", 0, usd(5000), usd(5000)],
      ["6100", 0, usd(400), usd(400)],
    ]);
  });

  it("covers only the dates asked for, both ends included", () => {
    const l = sample();
    // 1 to 15 October: consulting 10000 and products 3000; rent 2000 and software 500.
    const first = incomeStatement(l, { from: "2026-10-01", to: "2026-10-15" }).currencies[0];
    expect(first).toMatchObject({
      totalIncomeMinor: usd(13000),
      totalExpensesMinor: usd(2500),
      netIncomeMinor: usd(10500),
    });
    // Exactly one day: 28 October is the payroll entry only.
    const day = incomeStatement(l, { from: "2026-10-28", to: "2026-10-28" }).currencies[0];
    expect(day).toMatchObject({
      totalIncomeMinor: 0n,
      totalExpensesMinor: usd(5400),
      netIncomeMinor: -usd(5400),
    });
    // The two halves of the month add up to the month.
    const second = incomeStatement(l, { from: "2026-10-16", to: "2026-10-31" }).currencies[0];
    expect((first?.netIncomeMinor ?? 0n) + (second?.netIncomeMinor ?? 0n)).toBe(usd(8950));
  });

  it("shows nothing for a month with no activity, and zero lines only when asked", () => {
    const l = sample();
    const empty = incomeStatement(l, { from: "2026-11-01", to: "2026-11-30" }).currencies[0];
    expect(empty).toMatchObject({ income: [], expenses: [], netIncomeMinor: 0n });
    const withZero = incomeStatement(l, {
      from: "2026-11-01",
      to: "2026-11-30",
      includeZero: true,
    });
    // opex with its three children, salaries and employer taxes.
    expect(flattenNodes(withZero.currencies[0]?.expenses ?? [])).toHaveLength(6);
  });

  it("rejects bad dates and a reversed range", () => {
    const l = sample();
    expectCode(() => incomeStatement(l, { from: "2026-10-31", to: "2026-10-01" }), "INVALID_INPUT");
    expectCode(() => incomeStatement(l, { from: "nope", to: "2026-10-01" }), "INVALID_INPUT");
    expectCode(() => incomeStatement(l, { from: "2026-10-01", to: "2026-10-32" }), "INVALID_INPUT");
  });
});

describe("balance sheet (October sample)", () => {
  it("satisfies assets = liabilities + equity, with the running result as current earnings", () => {
    const bs = balanceSheet(sample(), { asOf: "2026-10-31" });
    const c = bs.currencies[0];
    expect(c).toMatchObject({
      currency: "USD",
      totalAssetsMinor: usd(33220), // bank 28420 + receivables 4800
      totalLiabilitiesMinor: usd(4270), // VAT 2870 + payroll taxes 1400, payables nil
      currentEarningsMinor: usd(8950), // 17000 - 8050
      totalEquityMinor: usd(28950), // capital 20000 + 8950
      differenceMinor: 0n,
      balanced: true,
    });
    expect(bs.balanced).toBe(true);
    expect(flattenNodes(c?.assets ?? []).map((n) => [n.code, n.totalMinor])).toEqual([
      ["1000", usd(28420)],
      ["1100", usd(4800)],
    ]);
    expect(flattenNodes(c?.liabilities ?? []).map((n) => [n.code, n.totalMinor])).toEqual([
      ["2100", usd(2870)],
      ["2200", usd(1400)],
    ]);
    expect(flattenNodes(c?.equity ?? []).map((n) => [n.code, n.totalMinor])).toEqual([
      ["3000", usd(20000)],
    ]);
  });

  it("holds at any date, not only at month end", () => {
    // 15 October: assets 33200; payables 600 + VAT 2100; capital 20000 + earnings 13000 - 2500.
    const c = balanceSheet(sample(), { asOf: "2026-10-15" }).currencies[0];
    expect(c).toMatchObject({
      totalAssetsMinor: usd(33200),
      totalLiabilitiesMinor: usd(2700),
      currentEarningsMinor: usd(10500),
      totalEquityMinor: usd(30500),
      balanced: true,
    });
  });

  it("is all zero before any entry", () => {
    const c = balanceSheet(sample(), { asOf: "2026-09-30" }).currencies[0];
    expect(c).toMatchObject({
      assets: [],
      liabilities: [],
      equity: [],
      totalAssetsMinor: 0n,
      totalEquityMinor: 0n,
      balanced: true,
    });
  });

  it("rejects a bad date", () => {
    expectCode(() => balanceSheet(sample(), { asOf: "2026-10" }), "INVALID_INPUT");
  });
});

describe("account ledger", () => {
  it("runs the balance line by line (bank, October)", () => {
    const a = accountLedger(sample(), "bank");
    expect(a).toMatchObject({
      code: "1000",
      name: "Bank",
      type: "asset",
      currency: "USD",
      scale: 2,
    });
    expect(a.openingMinor).toBe(0n);
    expect(
      a.rows.map((r) => [r.date, r.entryId, r.debitMinor, r.creditMinor, r.balanceMinor]),
    ).toEqual([
      ["2026-10-01", "je-001", usd(20000), 0n, usd(20000)],
      ["2026-10-05", "je-003", 0n, usd(2400), usd(17600)],
      ["2026-10-12", "je-005", usd(3600), 0n, usd(21200)],
      ["2026-10-15", "je-006", usd(12000), 0n, usd(33200)],
      ["2026-10-20", "je-007", 0n, usd(600), usd(32600)],
      ["2026-10-28", "je-008", 0n, usd(4000), usd(28600)],
      ["2026-10-29", "je-009", 0n, usd(180), usd(28420)],
    ]);
    expect(a.totalDebitMinor).toBe(usd(35600));
    expect(a.totalCreditMinor).toBe(usd(7180));
    expect(a.closingMinor).toBe(usd(28420));
  });

  it("starts a window from the balance carried in", () => {
    const a = accountLedger(sample(), "bank", { from: "2026-10-10", to: "2026-10-20" });
    expect(a.openingMinor).toBe(usd(17600)); // 20000 - 2400
    expect(a.rows.map((r) => [r.entryId, r.balanceMinor])).toEqual([
      ["je-005", usd(21200)],
      ["je-006", usd(33200)],
      ["je-007", usd(32600)],
    ]);
    expect(a.totalDebitMinor).toBe(usd(15600));
    expect(a.totalCreditMinor).toBe(usd(600));
    expect(a.closingMinor).toBe(usd(32600));
    expect([a.from, a.to]).toEqual(["2026-10-10", "2026-10-20"]);
  });

  it("uses the natural sign of the account: a credit balance is positive for a liability", () => {
    const a = accountLedger(sample(), "vat");
    expect(a.rows.map((r) => r.balanceMinor)).toEqual([
      usd(2000), // INV-001 output VAT
      usd(1600), // rent input VAT 400
      usd(1500), // software 100
      usd(2100), // product sales 600
      usd(2070), // office supplies 30
      usd(2870), // INV-002 800
    ]);
    expect(a.closingMinor).toBe(usd(2870));
  });

  it("lists a header's descendants together, in date order", () => {
    const a = accountLedger(sample(), "revenue");
    expect(a.rows.map((r) => [r.entryId, r.accountId, r.balanceMinor])).toEqual([
      ["je-002", "consulting", usd(10000)],
      ["je-005", "products", usd(13000)],
      ["je-010", "consulting", usd(17000)],
    ]);
  });

  it("orders by booking date, then by posting order, whatever order entries were posted in", () => {
    const l = new Ledger({ clock: fakeClock() });
    l.addAccount({ id: "a", code: "1", name: "A", type: "asset", currency: "USD" });
    l.addAccount({ id: "b", code: "2", name: "B", type: "equity", currency: "USD" });
    const e = (id: string, date: string, n: bigint): NewEntry => ({
      id,
      date,
      memo: id,
      lines: [
        { account: "a", side: "debit", amountMinor: n },
        { account: "b", side: "credit", amountMinor: n },
      ],
    });
    l.post(e("late", "2026-03-20", 5n));
    l.post(e("early", "2026-03-02", 3n));
    l.post(e("same-1", "2026-03-10", 1n));
    l.post(e("same-2", "2026-03-10", 2n));
    const rows = accountLedger(l, "a").rows;
    expect(rows.map((r) => r.entryId)).toEqual(["early", "same-1", "same-2", "late"]);
    expect(rows.map((r) => r.balanceMinor)).toEqual([3n, 4n, 6n, 11n]);
  });

  it("shows a reversal as its own line, so the history stays visible", () => {
    const l = sample();
    l.reverse("je-003", "2026-10-06");
    const rent = accountLedger(l, "rent");
    expect(rent.rows.map((r) => [r.entryId, r.debitMinor, r.creditMinor, r.balanceMinor])).toEqual([
      ["je-003", usd(2000), 0n, usd(2000)],
      ["rev:je-003", 0n, usd(2000), 0n],
    ]);
    // The reversed rent leaves the income statement: net income rises by exactly that.
    const c = incomeStatement(l, { from: "2026-10-01", to: "2026-10-31" }).currencies[0];
    expect(c?.netIncomeMinor).toBe(usd(8950) + usd(2000));
    expect(trialBalance(l, { asOf: "2026-10-31" }).balanced).toBe(true);
    expect(balanceSheet(l, { asOf: "2026-10-31" }).balanced).toBe(true);
  });

  it("rejects an unknown account and bad dates", () => {
    const l = sample();
    expectCode(() => accountLedger(l, "nope"), "UNKNOWN_ACCOUNT");
    expectCode(() => accountLedger(l, "bank", { from: "2026-10" }), "INVALID_INPUT");
    expectCode(() => accountLedger(l, "bank", { to: "tomorrow" }), "INVALID_INPUT");
  });
});

describe("several currencies", () => {
  const fx = multiCurrencyLedger;

  it("keeps a trial balance total per currency and never converts", () => {
    const tb = trialBalance(fx(), { asOf: "2026-05-31" });
    expect(tb.totals.map((t) => [t.currency, t.debitMinor, t.creditMinor, t.balanced])).toEqual([
      // EUR: bank 50000 + 920 + 200 = 51120; credits 920 + 50000 + 200 = 51120
      ["EUR", usd(51120), usd(51120), true],
      // USD: bank 100000 - 1000 - 50 = 98950, clearing 1000, cost 50 = 100000; credit 100000
      ["USD", usd(100000), usd(100000), true],
    ]);
    expect(tb.balanced).toBe(true);
  });

  it("produces one statement per currency, sorted by code", () => {
    const l = fx();
    const is = incomeStatement(l, { from: "2026-05-01", to: "2026-05-31" });
    expect(
      is.currencies.map((c) => [
        c.currency,
        c.totalIncomeMinor,
        c.totalExpensesMinor,
        c.netIncomeMinor,
      ]),
    ).toEqual([
      ["EUR", usd(200), 0n, usd(200)],
      ["USD", 0n, usd(50), -usd(50)],
    ]);
    const bs = balanceSheet(l, { asOf: "2026-05-31" });
    expect(
      bs.currencies.map((c) => [c.currency, c.totalAssetsMinor, c.totalEquityMinor, c.balanced]),
    ).toEqual([
      // EUR equity: capital 50000 + clearing credit 920 + earnings 200
      ["EUR", usd(51120), usd(51120), true],
      // USD equity: capital 100000 less the clearing debit 1000 less the 50 cost
      ["USD", usd(98950), usd(98950), true],
    ]);
  });
});

describe("reports do not hide a broken ledger", () => {
  const withGhost = withGhostEntry;

  it("shows the difference in the trial balance and the balance sheet", () => {
    const view = withGhost(sample());
    const tb = trialBalance(view, { asOf: "2026-10-31" });
    expect(tb.balanced).toBe(false);
    expect(tb.totals[0]).toMatchObject({
      debitMinor: usd(41270) + usd(1),
      creditMinor: usd(41270) + usd(1) - 1n,
      balanced: false,
    });
    const bs = balanceSheet(view, { asOf: "2026-10-31" });
    expect(bs.balanced).toBe(false);
    expect(bs.currencies[0]?.differenceMinor).toBe(1n);
  });
});
