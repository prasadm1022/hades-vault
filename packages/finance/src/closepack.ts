/**
 * The monthly close pack: the statements for one month, the checks that say whether the books are
 * sound, the movement of every account and the month's journal, rendered as Markdown and CSV.
 *
 * Output is a pure function of the ledger log and the period: no clock, no random, no locale.
 * The same ledger state always renders byte for byte the same text.
 */
import { netByAccount, unbalancedEntries } from "./aggregate";
import { compareAccounts } from "./chart";
import { cmp, isValidPeriod, periodEnd, periodOf, periodStart } from "./dates";
import { fail } from "./errors";
import { formatDecimal } from "./money";
import {
  type BalanceSheet,
  type IncomeStatement,
  type StatementNode,
  type TrialBalance,
  balanceSheet,
  flattenNodes,
  incomeStatement,
  natural,
  trialBalance,
} from "./reports";
import { csvRaw, csvRow, csvText, md } from "./text";
import type { Account, AccountType, LedgerView, PostedEntry } from "./types";

export interface CloseCheck {
  readonly id: string;
  readonly title: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface ActivityRow {
  readonly accountId: string;
  readonly code: string;
  readonly name: string;
  readonly type: AccountType;
  readonly currency: string;
  readonly scale: number;
  /** Natural-sign balance before the period. */
  readonly openingMinor: bigint;
  /** Gross debits and credits posted in the period. */
  readonly debitsMinor: bigint;
  readonly creditsMinor: bigint;
  /** Natural-sign balance at the end of the period. */
  readonly closingMinor: bigint;
}

export interface FxPosition {
  readonly accountId: string;
  readonly code: string;
  readonly name: string;
  readonly currency: string;
  readonly scale: number;
  /** Natural-sign balance of the clearing account at the end of the period. */
  readonly balanceMinor: bigint;
}

export interface ClosePack {
  readonly period: string;
  readonly from: string;
  readonly to: string;
  readonly state: "open" | "locked";
  /**
   * What the pack was built from. A locked period points at the close record that sealed it, so
   * the pack stays identical when later months are posted; an open period points at the log head.
   */
  readonly basis: { readonly kind: "close-record" | "head"; readonly hash: string };
  readonly currencies: readonly string[];
  readonly scales: Readonly<Record<string, number>>;
  readonly accounts: readonly Account[];
  readonly checks: readonly CloseCheck[];
  /** Every check passed, including that the period is locked. */
  readonly ok: boolean;
  /** Every check except "period is locked" passed: the books are ready to be closed. */
  readonly readyToClose: boolean;
  readonly trialBalance: TrialBalance;
  readonly incomeStatement: IncomeStatement;
  readonly balanceSheet: BalanceSheet;
  readonly activity: readonly ActivityRow[];
  /** Entries dated in the period, by date then posting order. */
  readonly journal: readonly PostedEntry[];
  readonly fxClearing: readonly FxPosition[];
}

export const CHECK_IDS = {
  trialBalance: "TRIAL_BALANCE_ZERO",
  balanceSheet: "BALANCE_SHEET_EQUATION",
  entriesBalanced: "NO_UNBALANCED_ENTRIES",
  integrity: "LEDGER_INTEGRITY",
  rollForward: "ROLL_FORWARD",
  locked: "PERIOD_LOCKED",
} as const;

const fmt = (minor: bigint, scale: number): string => formatDecimal(minor, scale);

/** The closes still in effect after replaying every close and reopen, oldest first. */
function closesInEffect(view: LedgerView): { period: string; hash: string }[] {
  const stack: { period: string; hash: string }[] = [];
  for (const ev of view.periodEvents()) {
    if (ev.action === "close") stack.push({ period: ev.period, hash: ev.hash });
    else stack.pop();
  }
  return stack;
}

function gross(
  entries: readonly PostedEntry[],
  from: string,
  to: string,
): Map<string, { debit: bigint; credit: bigint }> {
  const out = new Map<string, { debit: bigint; credit: bigint }>();
  for (const e of entries) {
    if (e.date < from || e.date > to) continue;
    for (const l of e.lines) {
      const t = out.get(l.account) ?? { debit: 0n, credit: 0n };
      if (l.side === "debit") t.debit += l.amountMinor;
      else t.credit += l.amountMinor;
      out.set(l.account, t);
    }
  }
  return out;
}

/** Build the close pack for one month (YYYY-MM) from a ledger. Works for open and closed months. */
export function buildClosePack(view: LedgerView, period: string): ClosePack {
  if (!isValidPeriod(period)) fail("INVALID_INPUT", "period must be a month, YYYY-MM");
  const from = periodStart(period);
  const to = periodEnd(period);
  const entries = view.entries();
  // Only what has activity through the period end belongs in the pack. A currency or account
  // that appears later (a chart change in a following month) must not change a closed month.
  const seen = new Set(
    entries.filter((e) => e.date <= to).flatMap((e) => e.lines.map((l) => l.account)),
  );
  const live = new Set(
    view
      .accounts()
      .filter((a) => seen.has(a.id))
      .map((a) => a.currency),
  );
  const accounts = view.accounts().filter((a) => live.has(a.currency));
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const currencies = [...live].sort(cmp);
  const scales: Record<string, number> = {};
  for (const c of currencies) scales[c] = view.currencyScale(c);
  const scoped: LedgerView = {
    accounts: () => accounts,
    entries: () => entries,
    currencyScale: (c) => view.currencyScale(c),
    lockedThrough: () => view.lockedThrough(),
    isLocked: (d) => view.isLocked(d),
    periodEvents: () => view.periodEvents(),
    headHash: () => view.headHash(),
    verify: () => view.verify(),
  };

  const tb = trialBalance(scoped, { asOf: to });
  const is = incomeStatement(scoped, { from, to });
  const bs = balanceSheet(scoped, { asOf: to });

  // Opening, movement and closing are computed separately, so the roll-forward check compares
  // three independent passes over the entries rather than restating one of them.
  const openingNet = netByAccount(entries.filter((e) => e.date < from));
  const closingNet = netByAccount(entries, { to });
  const moves = gross(entries, from, to);
  const posting = accounts.filter((a) => !accounts.some((c) => c.parent === a.id));
  const activity: ActivityRow[] = [];
  const brokenRollForward: string[] = [];
  for (const a of posting.sort(compareAccounts)) {
    const opening = natural(a.type, openingNet.get(a.id) ?? 0n);
    const closing = natural(a.type, closingNet.get(a.id) ?? 0n);
    const m = moves.get(a.id) ?? { debit: 0n, credit: 0n };
    if (opening === 0n && closing === 0n && m.debit === 0n && m.credit === 0n) continue;
    if (closing !== opening + natural(a.type, m.debit - m.credit)) brokenRollForward.push(a.code);
    activity.push({
      accountId: a.id,
      code: a.code,
      name: a.name,
      type: a.type,
      currency: a.currency,
      scale: scales[a.currency] ?? 0,
      openingMinor: opening,
      debitsMinor: m.debit,
      creditsMinor: m.credit,
      closingMinor: closing,
    });
  }

  const journal = entries
    .filter((e) => e.date >= from && e.date <= to)
    .sort((a, b) => cmp(a.date, b.date) || a.seq - b.seq);

  const fxClearing: FxPosition[] = accounts
    .filter((a) => a.role === "fx-clearing" && seen.has(a.id))
    .map((a) => ({
      accountId: a.id,
      code: a.code,
      name: a.name,
      currency: a.currency,
      scale: scales[a.currency] ?? 0,
      balanceMinor: natural(a.type, closingNet.get(a.id) ?? 0n),
    }));

  const locked = view.isLocked(period);
  const covering = locked ? closesInEffect(view).find((c) => c.period >= period) : undefined;
  const basis =
    locked && covering
      ? ({ kind: "close-record", hash: covering.hash } as const)
      : ({ kind: "head", hash: view.headHash() } as const);

  const unlockedBefore = [
    ...new Set(entries.map((e) => periodOf(e.date)).filter((p) => p < period && !view.isLocked(p))),
  ].sort(cmp);
  const integrity = view.verify();
  // Entries after the period end are not part of this pack, so their count (and anything else
  // about later months) must not leak into a closed month's text.
  const inScope = entries.filter((e) => e.date <= to);
  const badEntries = unbalancedEntries(inScope, (id) => accountById.get(id));

  const checks: CloseCheck[] = [
    {
      id: CHECK_IDS.trialBalance,
      title: "Trial balance sums to zero in every currency",
      ok: tb.balanced,
      detail:
        tb.totals
          .map(
            (t) =>
              `${t.currency}: debits ${fmt(t.debitMinor, t.scale)} ${t.balanced ? "=" : "!="} credits ${fmt(t.creditMinor, t.scale)}`,
          )
          .join("; ") || "no accounts",
    },
    {
      id: CHECK_IDS.balanceSheet,
      title: "Balance sheet equation holds (assets = liabilities + equity)",
      ok: bs.balanced,
      detail:
        bs.currencies
          .map(
            (c) =>
              `${c.currency}: assets ${fmt(c.totalAssetsMinor, c.scale)} ${c.balanced ? "=" : "!="} liabilities ${fmt(c.totalLiabilitiesMinor, c.scale)} + equity ${fmt(c.totalEquityMinor, c.scale)}`,
          )
          .join("; ") || "no accounts",
    },
    {
      id: CHECK_IDS.entriesBalanced,
      title: "No unbalanced entries",
      ok: badEntries.length === 0,
      detail:
        badEntries.length === 0
          ? `${inScope.length} entries through ${to} checked, each balanced in every currency`
          : `unbalanced: ${badEntries.slice(0, 10).join(", ")}`,
    },
    {
      id: CHECK_IDS.integrity,
      title: "Ledger log is intact (hash chain verifies)",
      ok: integrity.ok,
      detail: integrity.ok
        ? "every record links to the one before it and matches its hash"
        : integrity.problems.slice(0, 5).join("; "),
    },
    {
      id: CHECK_IDS.rollForward,
      title: "Opening balance plus movement equals closing balance for every account",
      ok: brokenRollForward.length === 0,
      detail:
        brokenRollForward.length === 0
          ? `${activity.length} accounts checked`
          : `does not roll forward: ${brokenRollForward.slice(0, 10).join(", ")}`,
    },
    {
      id: CHECK_IDS.locked,
      title: "Period is locked",
      ok: locked,
      detail: locked
        ? `closed; sealed by the close record shown as the basis`
        : unlockedBefore.length > 0
          ? `open; earlier months with entries are not closed yet: ${unlockedBefore.join(", ")}`
          : `open; close ${period} after review`,
    },
  ];

  return {
    period,
    from,
    to,
    state: locked ? "locked" : "open",
    basis,
    currencies,
    scales,
    accounts,
    checks,
    ok: checks.every((c) => c.ok),
    readyToClose: checks.filter((c) => c.id !== CHECK_IDS.locked).every((c) => c.ok),
    trialBalance: tb,
    incomeStatement: is,
    balanceSheet: bs,
    activity,
    journal,
    fxClearing,
  };
}

// ---------------------------------------------------------------------------------------------
// Markdown

const NBSP = "\u00a0";
const indent = (level: number, text: string): string => `${NBSP.repeat(level * 2)}${text}`;

function table(
  headers: readonly string[],
  align: readonly ("l" | "r")[],
  rows: string[][],
): string[] {
  const out = [
    `| ${headers.join(" | ")} |`,
    `| ${align.map((a) => (a === "r" ? "---:" : "---")).join(" | ")} |`,
  ];
  for (const r of rows) out.push(`| ${r.join(" | ")} |`);
  return out;
}

const grouped = (minor: bigint, scale: number): string =>
  formatDecimal(minor, scale, { group: true });
const bold = (s: string): string => (s === "" ? "" : `**${s}**`);

function nodeRows(nodes: readonly StatementNode[], scale: number): string[][] {
  return flattenNodes(nodes).map((n) => [
    md(n.code),
    indent(n.level, md(n.name)),
    grouped(n.totalMinor, scale),
  ]);
}

/** The close pack as Markdown. Free text is escaped, so a memo cannot inject links, images or HTML. */
export function renderCloseMarkdown(pack: ClosePack): string {
  const L: string[] = [];
  const failed = pack.checks.filter((c) => !c.ok);
  L.push(`# Close pack ${pack.period}`, "");
  L.push(`- Period: ${pack.from} to ${pack.to}`);
  L.push(`- State: ${pack.state === "locked" ? "locked (closed)" : "open (not yet closed)"}`);
  L.push(
    `- Result: ${
      pack.ok
        ? "all checks passed"
        : pack.readyToClose
          ? "ready to close: every check passed except the period lock"
          : `${failed.length} check${failed.length === 1 ? "" : "s"} failed`
    }`,
  );
  L.push(`- Entries in period: ${pack.journal.length}`);
  L.push(`- Currencies: ${pack.currencies.map(md).join(", ") || "none"}`);
  L.push(
    `- Basis: ${pack.basis.kind === "close-record" ? "close record" : "ledger head"} \`${pack.basis.hash}\``,
  );
  L.push("", "## Checks", "");
  L.push(
    ...table(
      ["Check", "Result", "Detail"],
      ["l", "l", "l"],
      pack.checks.map((c) => [md(c.title), c.ok ? "PASS" : "FAIL", md(c.detail)]),
    ),
  );

  L.push("", `## Trial balance as of ${pack.to}`);
  for (const t of pack.trialBalance.totals) {
    L.push("", `### ${md(t.currency)}`, "");
    const rows = pack.trialBalance.rows
      .filter((r) => r.currency === t.currency)
      .map((r) => [
        md(r.code),
        md(r.name),
        r.debitMinor === 0n ? "" : grouped(r.debitMinor, r.scale),
        r.creditMinor === 0n ? "" : grouped(r.creditMinor, r.scale),
      ]);
    rows.push([
      "",
      bold("Total"),
      bold(grouped(t.debitMinor, t.scale)),
      bold(grouped(t.creditMinor, t.scale)),
    ]);
    L.push(...table(["Code", "Account", "Debit", "Credit"], ["l", "l", "r", "r"], rows));
  }

  L.push("", `## Income statement ${pack.incomeStatement.from} to ${pack.incomeStatement.to}`);
  if (pack.incomeStatement.currencies.length === 0) L.push("", "No income or expense accounts.");
  for (const c of pack.incomeStatement.currencies) {
    L.push("", `### ${md(c.currency)}`, "");
    const rows: string[][] = [["", bold("Income"), ""]];
    rows.push(...nodeRows(c.income, c.scale));
    rows.push(["", bold("Total income"), bold(grouped(c.totalIncomeMinor, c.scale))]);
    rows.push(["", bold("Expenses"), ""]);
    rows.push(...nodeRows(c.expenses, c.scale));
    rows.push(["", bold("Total expenses"), bold(grouped(c.totalExpensesMinor, c.scale))]);
    rows.push(["", bold("Net income"), bold(grouped(c.netIncomeMinor, c.scale))]);
    L.push(...table(["Code", "Account", "Amount"], ["l", "l", "r"], rows));
  }

  L.push("", `## Balance sheet as of ${pack.balanceSheet.asOf}`);
  for (const c of pack.balanceSheet.currencies) {
    L.push("", `### ${md(c.currency)}`, "");
    const rows: string[][] = [["", bold("Assets"), ""]];
    rows.push(...nodeRows(c.assets, c.scale));
    rows.push(["", bold("Total assets"), bold(grouped(c.totalAssetsMinor, c.scale))]);
    rows.push(["", bold("Liabilities"), ""]);
    rows.push(...nodeRows(c.liabilities, c.scale));
    rows.push(["", bold("Total liabilities"), bold(grouped(c.totalLiabilitiesMinor, c.scale))]);
    rows.push(["", bold("Equity"), ""]);
    rows.push(...nodeRows(c.equity, c.scale));
    rows.push([
      "",
      "Current earnings (not yet closed to equity)",
      grouped(c.currentEarningsMinor, c.scale),
    ]);
    rows.push(["", bold("Total equity"), bold(grouped(c.totalEquityMinor, c.scale))]);
    rows.push([
      "",
      bold("Assets less liabilities and equity"),
      bold(grouped(c.differenceMinor, c.scale)),
    ]);
    L.push(...table(["Code", "Account", "Amount"], ["l", "l", "r"], rows));
  }

  L.push("", "## Account activity", "");
  if (pack.activity.length === 0) L.push("No activity.");
  else {
    const sorted = [...pack.activity].sort((a, b) => cmp(a.currency, b.currency));
    L.push(
      ...table(
        ["Code", "Account", "Currency", "Opening", "Debits", "Credits", "Closing"],
        ["l", "l", "l", "r", "r", "r", "r"],
        sorted.map((a) => [
          md(a.code),
          md(a.name),
          md(a.currency),
          grouped(a.openingMinor, a.scale),
          grouped(a.debitsMinor, a.scale),
          grouped(a.creditsMinor, a.scale),
          grouped(a.closingMinor, a.scale),
        ]),
      ),
    );
  }

  if (pack.fxClearing.length > 0) {
    L.push("", "## Foreign exchange clearing", "");
    L.push(
      ...table(
        ["Code", "Account", "Currency", "Balance"],
        ["l", "l", "l", "r"],
        pack.fxClearing.map((f) => [
          md(f.code),
          md(f.name),
          md(f.currency),
          grouped(f.balanceMinor, f.scale),
        ]),
      ),
    );
  }

  L.push("", "## Journal", "");
  if (pack.journal.length === 0) L.push("No entries in this period.");
  else {
    const byId = new Map(pack.accounts.map((a) => [a.id, a]));
    const rows: string[][] = [];
    for (const e of pack.journal) {
      e.lines.forEach((l, i) => {
        const a = byId.get(l.account);
        const scale = a ? (pack.scales[a.currency] ?? 0) : 0;
        const memo = e.reversesId ? `${md(e.memo)} (reverses ${md(e.reversesId)})` : md(e.memo);
        rows.push([
          i === 0 ? e.date : "",
          i === 0 ? md(e.id) : "",
          i === 0 ? memo : "",
          a ? `${md(a.code)} ${md(a.name)}` : md(l.account),
          a ? md(a.currency) : "",
          l.side === "debit" ? grouped(l.amountMinor, scale) : "",
          l.side === "credit" ? grouped(l.amountMinor, scale) : "",
        ]);
      });
    }
    L.push(
      ...table(
        ["Date", "Entry", "Memo", "Account", "Currency", "Debit", "Credit"],
        ["l", "l", "l", "l", "l", "r", "r"],
        rows,
      ),
    );
  }

  L.push(
    "",
    "---",
    "",
    "Generated from the ledger log by @hades/finance. The output has no timestamps and depends only on the ledger state and the period. Finance drafts and records; it never moves money.",
    "",
  );
  return L.join("\n");
}

// ---------------------------------------------------------------------------------------------
// CSV

export type CloseCsvName =
  "checks" | "trial-balance" | "income-statement" | "balance-sheet" | "activity" | "journal";

const lines = (header: string[], rows: string[][]): string =>
  `${[csvRow(header), ...rows.map(csvRow)].join("\n")}\n`;

function statementRows(
  section: string,
  nodes: readonly StatementNode[],
  currency: string,
  scale: number,
): string[][] {
  return flattenNodes(nodes).map((n) => [
    "account",
    csvRaw(section),
    csvRaw(n.code),
    csvText(n.name),
    String(n.level),
    csvRaw(currency),
    fmt(n.totalMinor, scale),
  ]);
}

/** The close pack as CSV tables, one per section. Free text is neutralised against formula injection. */
export function renderCloseCsv(pack: ClosePack): Record<CloseCsvName, string> {
  const checks = lines(
    ["check_id", "result", "title", "detail"],
    pack.checks.map((c) => [
      csvRaw(c.id),
      c.ok ? "PASS" : "FAIL",
      csvText(c.title),
      csvText(c.detail),
    ]),
  );

  const tbRows: string[][] = [];
  for (const t of pack.trialBalance.totals) {
    for (const r of pack.trialBalance.rows.filter((x) => x.currency === t.currency)) {
      tbRows.push([
        "account",
        csvRaw(r.code),
        csvText(r.name),
        csvRaw(r.type),
        csvRaw(r.currency),
        fmt(r.debitMinor, r.scale),
        fmt(r.creditMinor, r.scale),
      ]);
    }
    tbRows.push([
      "total",
      "",
      "",
      "",
      csvRaw(t.currency),
      fmt(t.debitMinor, t.scale),
      fmt(t.creditMinor, t.scale),
    ]);
  }
  const trial = lines(
    ["row_type", "code", "account", "type", "currency", "debit", "credit"],
    tbRows,
  );

  const isRows: string[][] = [];
  for (const c of pack.incomeStatement.currencies) {
    isRows.push(...statementRows("income", c.income, c.currency, c.scale));
    isRows.push([
      "total",
      "income",
      "",
      "Total income",
      "",
      csvRaw(c.currency),
      fmt(c.totalIncomeMinor, c.scale),
    ]);
    isRows.push(...statementRows("expense", c.expenses, c.currency, c.scale));
    isRows.push([
      "total",
      "expense",
      "",
      "Total expenses",
      "",
      csvRaw(c.currency),
      fmt(c.totalExpensesMinor, c.scale),
    ]);
    isRows.push([
      "total",
      "net",
      "",
      "Net income",
      "",
      csvRaw(c.currency),
      fmt(c.netIncomeMinor, c.scale),
    ]);
  }
  const income = lines(
    ["row_type", "section", "code", "account", "level", "currency", "amount"],
    isRows,
  );

  const bsRows: string[][] = [];
  for (const c of pack.balanceSheet.currencies) {
    const tot = (section: string, label: string, v: bigint): string[] => [
      "total",
      section,
      "",
      label,
      "",
      csvRaw(c.currency),
      fmt(v, c.scale),
    ];
    bsRows.push(...statementRows("assets", c.assets, c.currency, c.scale));
    bsRows.push(tot("assets", "Total assets", c.totalAssetsMinor));
    bsRows.push(...statementRows("liabilities", c.liabilities, c.currency, c.scale));
    bsRows.push(tot("liabilities", "Total liabilities", c.totalLiabilitiesMinor));
    bsRows.push(...statementRows("equity", c.equity, c.currency, c.scale));
    bsRows.push([
      "computed",
      "equity",
      "",
      "Current earnings",
      "",
      csvRaw(c.currency),
      fmt(c.currentEarningsMinor, c.scale),
    ]);
    bsRows.push(tot("equity", "Total equity", c.totalEquityMinor));
    bsRows.push(tot("check", "Assets less liabilities and equity", c.differenceMinor));
  }
  const balance = lines(
    ["row_type", "section", "code", "account", "level", "currency", "amount"],
    bsRows,
  );

  const activity = lines(
    ["code", "account", "type", "currency", "opening", "debits", "credits", "closing"],
    [...pack.activity]
      .sort((a, b) => cmp(a.currency, b.currency))
      .map((a) => [
        csvRaw(a.code),
        csvText(a.name),
        csvRaw(a.type),
        csvRaw(a.currency),
        fmt(a.openingMinor, a.scale),
        fmt(a.debitsMinor, a.scale),
        fmt(a.creditsMinor, a.scale),
        fmt(a.closingMinor, a.scale),
      ]),
  );

  const byId = new Map(pack.accounts.map((a) => [a.id, a]));
  const jRows: string[][] = [];
  for (const e of pack.journal) {
    e.lines.forEach((l, i) => {
      const a = byId.get(l.account);
      const scale = a ? (pack.scales[a.currency] ?? 0) : 0;
      jRows.push([
        csvRaw(e.id),
        String(e.seq),
        csvRaw(e.date),
        csvText(e.memo),
        e.reversesId ? csvRaw(e.reversesId) : "",
        String(i + 1),
        a ? csvRaw(a.code) : "",
        a ? csvText(a.name) : csvRaw(l.account),
        csvRaw(l.side),
        a ? csvRaw(a.currency) : "",
        l.side === "debit" ? fmt(l.amountMinor, scale) : "",
        l.side === "credit" ? fmt(l.amountMinor, scale) : "",
        l.memo ? csvText(l.memo) : "",
      ]);
    });
  }
  const journal = lines(
    [
      "entry_id",
      "seq",
      "date",
      "memo",
      "reverses",
      "line",
      "account_code",
      "account",
      "side",
      "currency",
      "debit",
      "credit",
      "line_memo",
    ],
    jRows,
  );

  return {
    checks,
    "trial-balance": trial,
    "income-statement": income,
    "balance-sheet": balance,
    activity,
    journal,
  };
}

/** Every close pack file by name: `close-2026-10.md` and `close-2026-10-<section>.csv`. */
export function closePackFiles(pack: ClosePack): Record<string, string> {
  const files: Record<string, string> = { [`close-${pack.period}.md`]: renderCloseMarkdown(pack) };
  for (const [name, text] of Object.entries(renderCloseCsv(pack))) {
    files[`close-${pack.period}-${name}.csv`] = text;
  }
  return files;
}
