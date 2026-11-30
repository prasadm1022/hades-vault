import type { ClockPort } from "@hades/schemas";
import { expect } from "vitest";
import { Ledger, LedgerError, type NewEntry, smallBusinessChart } from "../src/index";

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
