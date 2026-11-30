import type { ClockPort } from "@hades/schemas";
import { expect } from "vitest";
import {
  Ledger,
  LedgerError,
  type LedgerView,
  type NewEntry,
  type PostedEntry,
  buildSampleLedger,
  smallBusinessChart,
} from "../src/index";

/** A clock that starts at a fixed instant and moves one second per reading. No real time. */
export function fakeClock(start = "2026-11-29T10:00:00.000Z"): ClockPort {
  let t = Date.parse(start);
  return {
    now: () => {
      const d = new Date(t);
      t += 1000;
      return d;
    },
  };
}

/** Run `fn` and assert it throws a LedgerError with the given code. */
export function expectCode(fn: () => unknown, code: string): LedgerError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(LedgerError);
    expect((e as LedgerError).code).toBe(code);
    return e as LedgerError;
  }
  throw new Error(`expected LedgerError ${code}, but nothing was thrown`);
}

/** A ledger with the small-business chart (USD) and no entries. */
export function chartLedger(): Ledger {
  const ledger = new Ledger({ clock: fakeClock() });
  for (const a of smallBusinessChart()) ledger.addAccount(a);
  return ledger;
}

/** A two-line entry moving `minor` from one account to another. */
export function simpleEntry(
  id: string,
  date: string,
  debit: string,
  credit: string,
  minor: bigint,
): NewEntry {
  return {
    id,
    date,
    memo: `entry ${id}`,
    lines: [
      { account: debit, side: "debit", amountMinor: minor },
      { account: credit, side: "credit", amountMinor: minor },
    ],
  };
}

/** Whole currency units as minor units at two decimals: usd(12, 50) is 12.50. */
export const usd = (dollars: number, cents = 0): bigint => BigInt(dollars) * 100n + BigInt(cents);

/** The October sample books on a fake clock (not closed). */
export const sampleLedger = (): Ledger => buildSampleLedger({ clock: fakeClock() });

/**
 * A USD and EUR ledger for May 2026: capital in both currencies, a conversion of 1000.00 USD to
 * 920.00 EUR through the clearing accounts, a EUR sale of 200.00 and a USD cost of 50.00.
 */
export function multiCurrencyLedger(): Ledger {
  const l = new Ledger({ clock: fakeClock() });
  const acct = (
    id: string,
    code: string,
    type: "asset" | "equity" | "income" | "expense",
    currency: string,
    role?: "fx-clearing",
  ) => l.addAccount({ id, code, name: id, type, currency, ...(role ? { role } : {}) });
  acct("bank-usd", "1000", "asset", "USD");
  acct("bank-eur", "1010", "asset", "EUR");
  acct("fx-usd", "1900", "equity", "USD", "fx-clearing");
  acct("fx-eur", "1910", "equity", "EUR", "fx-clearing");
  acct("cap-usd", "3000", "equity", "USD");
  acct("cap-eur", "3010", "equity", "EUR");
  acct("sales-eur", "4000", "income", "EUR");
  acct("cost-usd", "5000", "expense", "USD");
  const post = (id: string, date: string, lines: NewEntry["lines"]) =>
    l.post({ id, date, memo: id, lines });
  post("cap-usd", "2026-05-01", [
    { account: "bank-usd", side: "debit", amountMinor: usd(100000) },
    { account: "cap-usd", side: "credit", amountMinor: usd(100000) },
  ]);
  post("cap-eur", "2026-05-01", [
    { account: "bank-eur", side: "debit", amountMinor: usd(50000) },
    { account: "cap-eur", side: "credit", amountMinor: usd(50000) },
  ]);
  post("convert", "2026-05-02", [
    { account: "bank-eur", side: "debit", amountMinor: usd(920) },
    { account: "fx-eur", side: "credit", amountMinor: usd(920) },
    { account: "fx-usd", side: "debit", amountMinor: usd(1000) },
    { account: "bank-usd", side: "credit", amountMinor: usd(1000) },
  ]);
  post("sale", "2026-05-03", [
    { account: "bank-eur", side: "debit", amountMinor: usd(200) },
    { account: "sales-eur", side: "credit", amountMinor: usd(200) },
  ]);
  post("cost", "2026-05-04", [
    { account: "cost-usd", side: "debit", amountMinor: usd(50) },
    { account: "bank-usd", side: "credit", amountMinor: usd(50) },
  ]);
  return l;
}

/** A view of `l` with one extra entry (dated 31 Oct 2026) that is one cent short: debit 1.00, credit 0.99. */
export function withGhostEntry(l: Ledger): LedgerView {
  const ghost: PostedEntry = {
    id: "ghost",
    date: "2026-10-31",
    memo: "does not balance",
    lines: [
      { account: "bank", side: "debit", amountMinor: usd(1) },
      { account: "capital", side: "credit", amountMinor: usd(1) - 1n },
    ],
    meta: {},
    seq: 9999,
    postedAt: "2026-11-30T00:00:00.000Z",
    hash: "0".repeat(64),
  };
  return {
    accounts: () => l.accounts(),
    entries: () => [...l.entries(), ghost],
    currencyScale: (c) => l.currencyScale(c),
    lockedThrough: () => l.lockedThrough(),
    isLocked: (d) => l.isLocked(d),
    periodEvents: () => l.periodEvents(),
    headHash: () => l.headHash(),
    verify: () => l.verify(),
  };
}
