/**
 * Financial statements computed from the posted entries alone: trial balance, income statement,
 * balance sheet and account ledger. Everything is per currency; nothing is ever converted, so a
 * multi-currency ledger produces one statement per currency.
 *
 * Amounts are bigint minor units in the account's natural sign (a positive asset is a debit, a
 * positive liability is a credit), except in the trial balance, which has debit and credit columns.
 */
import { netByAccount } from "./aggregate";
import { type AccountNode, buildForest, compareAccounts } from "./chart";
import { cmp, isValidDate } from "./dates";
import { fail } from "./errors";
import { type Account, type AccountType, type LedgerView, NORMAL_SIDE } from "./types";

/** Debit-positive net to the account's natural sign. */
export const natural = (type: AccountType, net: bigint): bigint =>
  NORMAL_SIDE[type] === "debit" ? net : -net;

const requireDate = (name: string, value: string): void => {
  if (!isValidDate(value)) fail("INVALID_INPUT", `${name} must be a date, YYYY-MM-DD`);
};

const sum = (xs: readonly bigint[]): bigint => xs.reduce((a, b) => a + b, 0n);

/** Accounts that can hold postings (no children). */
const leaves = (accounts: readonly Account[]): Account[] => {
  const parents = new Set(accounts.flatMap((a) => (a.parent ? [a.parent] : [])));
  return accounts.filter((a) => !parents.has(a.id));
};

const currenciesOf = (accounts: readonly Account[]): string[] =>
  [...new Set(accounts.map((a) => a.currency))].sort(cmp);

// -------------------------------------------------------------------------------------------
// Trial balance

export interface TrialBalanceRow {
  readonly accountId: string;
  readonly code: string;
  readonly name: string;
  readonly type: AccountType;
  readonly currency: string;
  readonly scale: number;
  readonly debitMinor: bigint;
  readonly creditMinor: bigint;
}

export interface TrialBalanceTotal {
  readonly currency: string;
  readonly scale: number;
  readonly debitMinor: bigint;
  readonly creditMinor: bigint;
  readonly balanced: boolean;
}

export interface TrialBalance {
  readonly asOf: string;
  readonly rows: readonly TrialBalanceRow[];
  /** One total per currency that has accounts, sorted by currency code. */
  readonly totals: readonly TrialBalanceTotal[];
  readonly balanced: boolean;
}

/** Every posting account's balance on its natural side as of a date; totals must tie per currency. */
export function trialBalance(
  view: LedgerView,
  opts: { asOf: string; includeZero?: boolean },
): TrialBalance {
  requireDate("asOf", opts.asOf);
  const accounts = view.accounts();
  const net = netByAccount(view.entries(), { to: opts.asOf });
  const rows: TrialBalanceRow[] = [];
  for (const a of leaves(accounts).sort(compareAccounts)) {
    const n = net.get(a.id) ?? 0n;
    if (n === 0n && !opts.includeZero) continue;
    rows.push({
      accountId: a.id,
      code: a.code,
      name: a.name,
      type: a.type,
      currency: a.currency,
      scale: view.currencyScale(a.currency),
      debitMinor: n > 0n ? n : 0n,
      creditMinor: n < 0n ? -n : 0n,
    });
  }
  const totals = currenciesOf(accounts).map((currency): TrialBalanceTotal => {
    const mine = rows.filter((r) => r.currency === currency);
    const debitMinor = sum(mine.map((r) => r.debitMinor));
    const creditMinor = sum(mine.map((r) => r.creditMinor));
    return {
      currency,
      scale: view.currencyScale(currency),
      debitMinor,
      creditMinor,
      balanced: debitMinor === creditMinor,
    };
  });
  return { asOf: opts.asOf, rows, totals, balanced: totals.every((t) => t.balanced) };
}

// -------------------------------------------------------------------------------------------
// Statement trees

export interface StatementNode {
  readonly accountId: string;
  readonly code: string;
  readonly name: string;
  readonly type: AccountType;
  /** Depth in the chart: 0 for a top-level account. */
  readonly level: number;
  /** The account's own postings in natural sign; zero for a header. */
  readonly ownMinor: bigint;
  /** Own postings plus every descendant's, in natural sign. */
  readonly totalMinor: bigint;
  readonly children: readonly StatementNode[];
}

function toNodes(
  forest: readonly AccountNode[],
  net: ReadonlyMap<string, bigint>,
  level: number,
  includeZero: boolean,
): StatementNode[] {
  const out: StatementNode[] = [];
  for (const n of forest) {
    const a = n.account;
    const children = toNodes(n.children, net, level + 1, includeZero);
    const ownMinor = n.children.length === 0 ? natural(a.type, net.get(a.id) ?? 0n) : 0n;
    const totalMinor = ownMinor + sum(children.map((c) => c.totalMinor));
    // Keep an account with its own activity, or a header that still has a visible child.
    if (includeZero || ownMinor !== 0n || children.length > 0) {
      out.push({
        accountId: a.id,
        code: a.code,
        name: a.name,
        type: a.type,
        level,
        ownMinor,
        totalMinor,
        children,
      });
    }
  }
  return out;
}

/** Depth-first list of a statement tree, parents before children. */
export function flattenNodes(nodes: readonly StatementNode[]): StatementNode[] {
  return nodes.flatMap((n) => [n, ...flattenNodes(n.children)]);
}

const section = (
  accounts: readonly Account[],
  currency: string,
  type: AccountType,
  net: ReadonlyMap<string, bigint>,
  includeZero: boolean,
): StatementNode[] =>
  toNodes(
    buildForest(accounts.filter((a) => a.currency === currency && a.type === type)),
    net,
    0,
    includeZero,
  );

const total = (nodes: readonly StatementNode[]): bigint => sum(nodes.map((n) => n.totalMinor));

// -------------------------------------------------------------------------------------------
// Income statement

export interface CurrencyIncomeStatement {
  readonly currency: string;
  readonly scale: number;
  readonly income: readonly StatementNode[];
  readonly expenses: readonly StatementNode[];
  readonly totalIncomeMinor: bigint;
  readonly totalExpensesMinor: bigint;
  /** Income minus expenses. */
  readonly netIncomeMinor: bigint;
}

export interface IncomeStatement {
  readonly from: string;
  readonly to: string;
  readonly currencies: readonly CurrencyIncomeStatement[];
}

/** Income and expense accounts over a date range (both ends inclusive), with roll-ups. */
export function incomeStatement(
  view: LedgerView,
  opts: { from: string; to: string; includeZero?: boolean },
): IncomeStatement {
  requireDate("from", opts.from);
  requireDate("to", opts.to);
  if (opts.from > opts.to) fail("INVALID_INPUT", "from must not be after to");
  const accounts = view.accounts();
  const net = netByAccount(view.entries(), { from: opts.from, to: opts.to });
  const includeZero = opts.includeZero ?? false;
  const pl = accounts.filter((a) => a.type === "income" || a.type === "expense");
  const currencies = currenciesOf(pl).map((currency): CurrencyIncomeStatement => {
    const income = section(pl, currency, "income", net, includeZero);
    const expenses = section(pl, currency, "expense", net, includeZero);
    const totalIncomeMinor = total(income);
    const totalExpensesMinor = total(expenses);
    return {
      currency,
      scale: view.currencyScale(currency),
      income,
      expenses,
      totalIncomeMinor,
      totalExpensesMinor,
      netIncomeMinor: totalIncomeMinor - totalExpensesMinor,
    };
  });
  return { from: opts.from, to: opts.to, currencies };
}

// -------------------------------------------------------------------------------------------
// Balance sheet

export interface CurrencyBalanceSheet {
  readonly currency: string;
  readonly scale: number;
  readonly assets: readonly StatementNode[];
  readonly liabilities: readonly StatementNode[];
  readonly equity: readonly StatementNode[];
  /**
   * Income minus expenses from the start of the books to the date. Entries are never rolled into
   * retained earnings, so the balance sheet carries the running result as a computed equity line.
   */
  readonly currentEarningsMinor: bigint;
  readonly totalAssetsMinor: bigint;
  readonly totalLiabilitiesMinor: bigint;
  /** Equity accounts plus current earnings. */
  readonly totalEquityMinor: bigint;
  /** Assets minus (liabilities plus equity); zero when the books are sound. */
  readonly differenceMinor: bigint;
  readonly balanced: boolean;
}

export interface BalanceSheet {
  readonly asOf: string;
  readonly currencies: readonly CurrencyBalanceSheet[];
  readonly balanced: boolean;
}

/** Assets, liabilities and equity as of a date, with the accounting equation checked per currency. */
export function balanceSheet(
  view: LedgerView,
  opts: { asOf: string; includeZero?: boolean },
): BalanceSheet {
  requireDate("asOf", opts.asOf);
  const accounts = view.accounts();
  const net = netByAccount(view.entries(), { to: opts.asOf });
  const includeZero = opts.includeZero ?? false;
  const currencies = currenciesOf(accounts).map((currency): CurrencyBalanceSheet => {
    const assets = section(accounts, currency, "asset", net, includeZero);
    const liabilities = section(accounts, currency, "liability", net, includeZero);
    const equity = section(accounts, currency, "equity", net, includeZero);
    const earnings = sum(
      accounts
        .filter((a) => a.currency === currency && (a.type === "income" || a.type === "expense"))
        .map((a) => -(net.get(a.id) ?? 0n)),
    );
    const totalAssetsMinor = total(assets);
    const totalLiabilitiesMinor = total(liabilities);
    const totalEquityMinor = total(equity) + earnings;
    const differenceMinor = totalAssetsMinor - (totalLiabilitiesMinor + totalEquityMinor);
    return {
      currency,
      scale: view.currencyScale(currency),
      assets,
      liabilities,
      equity,
      currentEarningsMinor: earnings,
      totalAssetsMinor,
      totalLiabilitiesMinor,
      totalEquityMinor,
      differenceMinor,
      balanced: differenceMinor === 0n,
    };
  });
  return { asOf: opts.asOf, currencies, balanced: currencies.every((c) => c.balanced) };
}

// -------------------------------------------------------------------------------------------
// Account ledger

export interface AccountLedgerRow {
  readonly date: string;
  readonly entryId: string;
  readonly seq: number;
  readonly memo: string;
  readonly lineMemo?: string;
  /** The posting account the line belongs to (differs from the ledger's account for a header). */
  readonly accountId: string;
  readonly debitMinor: bigint;
  readonly creditMinor: bigint;
  /** Running balance in natural sign after this line. */
  readonly balanceMinor: bigint;
}

export interface AccountLedger {
  readonly accountId: string;
  readonly code: string;
  readonly name: string;
  readonly type: AccountType;
  readonly currency: string;
  readonly scale: number;
  readonly from?: string;
  readonly to?: string;
  readonly openingMinor: bigint;
  readonly rows: readonly AccountLedgerRow[];
  readonly totalDebitMinor: bigint;
  readonly totalCreditMinor: bigint;
  readonly closingMinor: bigint;
}

/** One account's lines in date order with a running balance. A header lists its descendants' lines. */
export function accountLedger(
  view: LedgerView,
  accountId: string,
  opts: { from?: string; to?: string } = {},
): AccountLedger {
  if (opts.from !== undefined) requireDate("from", opts.from);
  if (opts.to !== undefined) requireDate("to", opts.to);
  const accounts = view.accounts();
  const account = accounts.find((a) => a.id === accountId);
  if (!account) fail("UNKNOWN_ACCOUNT", `no account ${accountId}`);
  const members = new Set<string>();
  const collect = (id: string): void => {
    members.add(id);
    for (const a of accounts) if (a.parent === id) collect(a.id);
  };
  collect(accountId);
  const sign = natural(account.type, 1n);

  const ordered = [...view.entries()].sort((a, b) => cmp(a.date, b.date) || a.seq - b.seq);
  let opening = 0n;
  let running = 0n;
  let totalDebit = 0n;
  let totalCredit = 0n;
  const rows: AccountLedgerRow[] = [];
  for (const e of ordered) {
    if (opts.to !== undefined && e.date > opts.to) continue;
    const before = opts.from !== undefined && e.date < opts.from;
    for (const l of e.lines) {
      if (!members.has(l.account)) continue;
      const delta = (l.side === "debit" ? l.amountMinor : -l.amountMinor) * sign;
      running += delta;
      if (before) {
        opening = running;
        continue;
      }
      if (l.side === "debit") totalDebit += l.amountMinor;
      else totalCredit += l.amountMinor;
      rows.push({
        date: e.date,
        entryId: e.id,
        seq: e.seq,
        memo: e.memo,
        ...(l.memo !== undefined ? { lineMemo: l.memo } : {}),
        accountId: l.account,
        debitMinor: l.side === "debit" ? l.amountMinor : 0n,
        creditMinor: l.side === "credit" ? l.amountMinor : 0n,
        balanceMinor: running,
      });
    }
  }
  return {
    accountId: account.id,
    code: account.code,
    name: account.name,
    type: account.type,
    currency: account.currency,
    scale: view.currencyScale(account.currency),
    ...(opts.from !== undefined ? { from: opts.from } : {}),
    ...(opts.to !== undefined ? { to: opts.to } : {}),
    openingMinor: opening,
    rows,
    totalDebitMinor: totalDebit,
    totalCreditMinor: totalCredit,
    closingMinor: running,
  };
}
