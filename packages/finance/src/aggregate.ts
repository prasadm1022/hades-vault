/**
 * Pure aggregation over posted entries. Reports and the close pack call these directly, so they
 * work from the entries alone and do not trust any cached balance in the engine.
 */
import type { Account, PostedEntry, Side } from "./types";

export interface Totals {
  debit: bigint;
  credit: bigint;
}

/** Debits and credits of one entry, per currency of the accounts it touches. */
export function entryTotals(
  entry: Pick<PostedEntry, "lines">,
  accountOf: (id: string) => Account | undefined,
): Map<string, Totals> {
  const out = new Map<string, Totals>();
  for (const line of entry.lines) {
    const a = accountOf(line.account);
    const cur = a?.currency ?? "?";
    let t = out.get(cur);
    if (!t) {
      t = { debit: 0n, credit: 0n };
      out.set(cur, t);
    }
    if (line.side === "debit") t.debit += line.amountMinor;
    else t.credit += line.amountMinor;
  }
  return out;
}

/** Ids of entries whose debits and credits differ in any currency, or that touch an unknown account. */
export function unbalancedEntries(
  entries: readonly PostedEntry[],
  accountOf: (id: string) => Account | undefined,
): string[] {
  const bad: string[] = [];
  for (const e of entries) {
    const totals = entryTotals(e, accountOf);
    if (totals.has("?") || [...totals.values()].some((t) => t.debit !== t.credit)) bad.push(e.id);
  }
  return bad;
}

export interface DateRange {
  /** Inclusive lower bound, YYYY-MM-DD. */
  from?: string;
  /** Inclusive upper bound, YYYY-MM-DD. */
  to?: string;
}

/**
 * Net position per account: debits minus credits (debit-positive) over the entries inside the
 * date range. Callers flip the sign for credit-normal accounts.
 */
export function netByAccount(
  entries: readonly PostedEntry[],
  range: DateRange = {},
): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const e of entries) {
    if (range.from !== undefined && e.date < range.from) continue;
    if (range.to !== undefined && e.date > range.to) continue;
    for (const l of e.lines) {
      const delta = l.side === "debit" ? l.amountMinor : -l.amountMinor;
      out.set(l.account, (out.get(l.account) ?? 0n) + delta);
    }
  }
  return out;
}

export const oppositeSide = (s: Side): Side => (s === "debit" ? "credit" : "debit");
