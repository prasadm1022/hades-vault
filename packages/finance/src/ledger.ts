/**
 * The double-entry engine. Clean-room, written from accounting principles:
 *
 * - Every change is a record appended to an append-only, hash-chained log (see records.ts):
 *   currencies, accounts, journal entries, period closes and reopens. Current state is derived
 *   by replaying the log, and the same rule checks run on live writes and on replay, so a store
 *   or snapshot cannot smuggle in something a live write would have refused.
 * - Posted entries are immutable. There is no update or delete. A mistake is corrected by a
 *   reversing entry, which must be the exact mirror of the entry it reverses.
 * - An entry must balance in every currency. Entries that span currencies must pass through the
 *   designated fx-clearing account of each currency, so there is never an implicit conversion.
 * - Closing a month locks it and every earlier month. Posting into a locked month is refused.
 *   Reopening is an explicit, recorded act and goes latest-first.
 *
 * The engine never moves money. It only records what happened.
 */
import { canonicalJson, type ClockPort, IsoTimestamp } from "@hades/schemas";
import { netByAccount, oppositeSide, unbalancedEntries } from "./aggregate";
import { compareAccounts } from "./chart";
import { isValidDate, isValidPeriod, periodOf } from "./dates";
import { LedgerError, fail } from "./errors";
import { DEFAULT_CURRENCY_SCALES, MAX_AMOUNT_MINOR, formatDecimal, parseDecimal } from "./money";
import { bodyOf, recordHash, sealRecord, verifyChain } from "./records";
import {
  type ParseSnapshotOptions,
  buildSnapshot,
  parseSnapshot,
  serializeSnapshot,
} from "./snapshot";
import { type LedgerStore, MemoryLedgerStore } from "./store";
import {
  type Account,
  type AccountInput,
  AccountInputSchema,
  BALANCE_SHEET_TYPES,
  type EntryBody,
  EntryInputSchema,
  GENESIS_HASH,
  type IntegrityReport,
  type LedgerRecord,
  LedgerRecordSchema,
  type LedgerView,
  type MetaValue,
  NORMAL_SIDE,
  type NewEntry,
  NewEntrySchema,
  PeriodString,
  type PeriodEvent,
  type PeriodResult,
  type PostResult,
  type PostedEntry,
  type RecordBody,
  RecordBodySchema,
  deepFreeze,
  describeIssues,
} from "./types";

export interface LedgerOptions {
  /** Where the log lives. Defaults to a fresh in-memory store. An existing log is replayed and verified. */
  store?: LedgerStore;
  /** Source of `postedAt` timestamps. Inject a fake in tests. */
  clock?: ClockPort;
}

export interface PostOptions {
  /**
   * Makes a retry safe: posting again with the same key and the same content returns the
   * original entry (`replayed: true`); the same key with different content is an error.
   */
  idempotencyKey?: string;
}

export interface ReverseOptions extends PostOptions {
  /** Id of the reversing entry. Defaults to `rev:<entryId>`. */
  id?: string;
  memo?: string;
  meta?: Record<string, MetaValue>;
}

type EntryRecordBody = Extract<RecordBody, { type: "entry" }>;

interface Mark {
  readonly period: string;
  readonly event: PeriodEvent;
}

interface State {
  currencies: Map<string, number>;
  accounts: Map<string, Account>;
  byCode: Map<string, string>;
  children: Map<string, string[]>;
  fxClearing: Map<string, string>;
  /** Accounts that have at least one posted line. */
  posted: Set<string>;
  /** Debits minus credits per account, kept up to date as entries are applied. */
  net: Map<string, bigint>;
  entries: PostedEntry[];
  entryById: Map<string, PostedEntry>;
  byKey: Map<string, PostedEntry>;
  reversedBy: Map<string, string>;
  /** Closes in effect, oldest first. The last one is the lock frontier. */
  closed: Mark[];
  events: PeriodEvent[];
  head: { seq: number; hash: string };
}

const emptyState = (): State => ({
  currencies: new Map(),
  accounts: new Map(),
  byCode: new Map(),
  children: new Map(),
  fxClearing: new Map(),
  posted: new Set(),
  net: new Map(),
  entries: [],
  entryById: new Map(),
  byKey: new Map(),
  reversedBy: new Map(),
  closed: [],
  events: [],
  head: { seq: 0, hash: GENESIS_HASH },
});

const SYSTEM_CLOCK: ClockPort = { now: () => new Date() };

const must = <T>(v: T | undefined, what: string): T => {
  if (v === undefined) throw new LedgerError("CORRUPT", `internal: missing ${what}`);
  return v;
};

/** Cut text to `max` UTF-16 units without splitting a surrogate pair. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out.trimEnd();
}

type Linelike = { account: string; side: string; amountMinor: bigint | string; memo?: string };

/** The part of an entry that identifies "the same posting": everything but id, key and log position. */
function payloadKey(e: {
  date: string;
  memo: string;
  lines: readonly Linelike[];
  reversesId?: string;
  meta: Readonly<Record<string, MetaValue>>;
}): string {
  return canonicalJson({
    date: e.date,
    memo: e.memo,
    lines: e.lines.map((l) => ({
      account: l.account,
      side: l.side,
      amountMinor: String(l.amountMinor),
      memo: l.memo,
    })),
    reversesId: e.reversesId,
    meta: e.meta,
  });
}

export class Ledger implements LedgerView {
  readonly #store: LedgerStore;
  readonly #clock: ClockPort;
  #s: State = emptyState();
  #accountsCache: readonly Account[] | undefined;

  constructor(opts: LedgerOptions = {}) {
    this.#store = opts.store ?? new MemoryLedgerStore();
    this.#clock = opts.clock ?? SYSTEM_CLOCK;
    for (const r of this.#store.all()) this.#replay(r);
  }

  /** Rebuild a ledger from a snapshot file, verifying its hashes and re-checking every rule. */
  static fromSnapshot(
    text: string,
    opts: ParseSnapshotOptions & { clock?: ClockPort } = {},
  ): Ledger {
    const snap = parseSnapshot(text, opts);
    return new Ledger({
      store: new MemoryLedgerStore(snap.records),
      ...(opts.clock ? { clock: opts.clock } : {}),
    });
  }

  // -------------------------------------------------------------------------------------------
  // Currencies and the chart of accounts

  /** Register a currency and its decimal places. Registering the same pair again is a no-op. */
  registerCurrency(code: string, scale: number): void {
    const existing = this.#s.currencies.get(code);
    if (existing !== undefined) {
      if (existing === scale) return;
      fail("CURRENCY_CONFLICT", `${code} is registered with scale ${existing}, not ${scale}`);
    }
    this.#append({ type: "currency", code, scale });
  }

  /** Decimal places of a registered currency. */
  currencyScale(currency: string): number {
    const scale = this.#s.currencies.get(currency);
    if (scale === undefined) fail("UNKNOWN_CURRENCY", `currency ${currency} is not registered`);
    return scale;
  }

  currencies(): ReadonlyMap<string, number> {
    return new Map(this.#s.currencies);
  }

  /**
   * Add an account. Common ISO currencies are registered automatically; others need
   * `registerCurrency` first. A child has the same type and currency as its parent; an account
   * with children is a header and cannot be posted to, and an account that already has postings
   * cannot gain children. `role: "fx-clearing"` designates the one trading account of a currency.
   */
  addAccount(input: AccountInput): Account {
    const parsed = AccountInputSchema.safeParse(input);
    if (!parsed.success) fail("INVALID_INPUT", describeIssues(parsed.error));
    const account: Account = parsed.data;
    const known =
      this.#s.currencies.get(account.currency) ?? DEFAULT_CURRENCY_SCALES[account.currency];
    if (known === undefined) {
      fail("UNKNOWN_CURRENCY", `currency ${account.currency} is not registered; register it first`);
    }
    // Check everything else before registering the currency, so a refused account leaves no trace.
    this.#checkAccount(account, true);
    if (!this.#s.currencies.has(account.currency)) {
      this.#append({ type: "currency", code: account.currency, scale: known });
    }
    this.#append({ type: "account", account });
    return must(this.#s.accounts.get(account.id), "account");
  }

  /** Activate or deactivate an account. Inactive accounts refuse new postings; history stays. */
  setAccountActive(id: string, active: boolean): Account {
    const a = this.#s.accounts.get(id);
    if (!a) fail("UNKNOWN_ACCOUNT", `no account ${id}`);
    if (a.active === active) return a;
    this.#append({ type: "account-status", id, active });
    return must(this.#s.accounts.get(id), "account");
  }

  account(id: string): Account | undefined {
    return this.#s.accounts.get(id);
  }

  /** All accounts sorted by code. */
  accounts(): readonly Account[] {
    this.#accountsCache ??= [...this.#s.accounts.values()].sort(compareAccounts);
    return this.#accountsCache;
  }

  childrenOf(id: string): readonly Account[] {
    return (this.#s.children.get(id) ?? [])
      .map((c) => must(this.#s.accounts.get(c), "child"))
      .sort(compareAccounts);
  }

  /** True when the account has children (a header, not postable). */
  isHeader(id: string): boolean {
    return (this.#s.children.get(id)?.length ?? 0) > 0;
  }

  /** The designated fx-clearing account of a currency, if any. */
  fxClearingAccount(currency: string): Account | undefined {
    const id = this.#s.fxClearing.get(currency);
    return id === undefined ? undefined : this.#s.accounts.get(id);
  }

  // -------------------------------------------------------------------------------------------
  // Journal

  /** Post a balanced entry. Returns the immutable posted entry. */
  post(input: NewEntry, opts: PostOptions = {}): PostResult {
    const parsed = NewEntrySchema.safeParse(input);
    if (!parsed.success) fail("INVALID_INPUT", describeIssues(parsed.error));
    const e = parsed.data;
    return this.#postBody(
      {
        id: e.id,
        date: e.date,
        memo: e.memo,
        lines: e.lines.map((l) => ({
          account: l.account,
          side: l.side,
          amountMinor: l.amountMinor.toString(),
          ...(l.memo !== undefined ? { memo: l.memo } : {}),
        })),
        ...(e.reversesId !== undefined ? { reversesId: e.reversesId } : {}),
        meta: e.meta ?? {},
      },
      opts.idempotencyKey,
    );
  }

  /**
   * Post an entry from untrusted JSON (a tool call, a file). Each line gives either `amount`, a
   * decimal in major units that must fit the account currency's decimal places, or `amountMinor`.
   */
  postJson(input: unknown, opts: PostOptions = {}): PostResult {
    const parsed = EntryInputSchema.safeParse(input);
    if (!parsed.success) fail("INVALID_INPUT", describeIssues(parsed.error));
    const e = parsed.data;
    const lines = e.lines.map((l) => {
      let amountMinor: string;
      if (l.amountMinor !== undefined) amountMinor = l.amountMinor;
      else {
        const acct = this.#s.accounts.get(l.account);
        if (!acct) return fail("UNKNOWN_ACCOUNT", `no account ${l.account}`);
        const minor = parseDecimal(l.amount ?? "", this.currencyScale(acct.currency));
        if (minor <= 0n) fail("INVALID_INPUT", "line amounts must be positive");
        amountMinor = minor.toString();
      }
      return {
        account: l.account,
        side: l.side,
        amountMinor,
        ...(l.memo !== undefined ? { memo: l.memo } : {}),
      };
    });
    return this.#postBody(
      {
        id: e.id,
        date: e.date,
        memo: e.memo,
        lines,
        ...(e.reversesId !== undefined ? { reversesId: e.reversesId } : {}),
        meta: e.meta ?? {},
      },
      opts.idempotencyKey,
    );
  }

  /**
   * Correct an entry by posting its exact mirror (every line on the opposite side) dated `date`.
   * The reversal must fall in an open period. An entry can be reversed once; repeating the same
   * call returns the existing reversal.
   */
  reverse(entryId: string, date: string, opts: ReverseOptions = {}): PostResult {
    const o = this.#s.entryById.get(entryId);
    if (!o) fail("UNKNOWN_ENTRY", `no entry ${entryId}`);
    const existingId = this.#s.reversedBy.get(entryId);
    if (existingId !== undefined) {
      const existing = must(this.#s.entryById.get(existingId), "reversal");
      if (existing.date === date && (opts.id === undefined || opts.id === existing.id)) {
        return { entry: existing, replayed: true };
      }
      fail("ALREADY_REVERSED", `entry ${entryId} was already reversed by ${existingId}`);
    }
    return this.#postBody(
      {
        id: opts.id ?? `rev:${entryId}`,
        date,
        memo: opts.memo ?? clip(`Reversal of ${entryId}: ${o.memo}`, 500),
        lines: o.lines.map((l) => ({
          account: l.account,
          side: oppositeSide(l.side),
          amountMinor: l.amountMinor.toString(),
          ...(l.memo !== undefined ? { memo: l.memo } : {}),
        })),
        reversesId: entryId,
        meta: opts.meta ?? {},
      },
      opts.idempotencyKey,
    );
  }

  entry(id: string): PostedEntry | undefined {
    return this.#s.entryById.get(id);
  }

  /** The entry that reversed `id`, if any. */
  reversalOf(id: string): PostedEntry | undefined {
    const r = this.#s.reversedBy.get(id);
    return r === undefined ? undefined : this.#s.entryById.get(r);
  }

  /** All entries in posting order. */
  entries(): readonly PostedEntry[] {
    return this.#s.entries.slice();
  }

  // -------------------------------------------------------------------------------------------
  // Periods

  /**
   * Close a month: it and every earlier month become read-only. Months must be closed in order
   * (every earlier month that has entries must already be closed). Closing a month that is
   * already locked is a no-op that returns the close that covers it.
   */
  closePeriod(period: string, opts: { by?: string; note?: string } = {}): PeriodResult {
    if (!PeriodString.safeParse(period).success) fail("INVALID_INPUT", "expected a month, YYYY-MM");
    const frontier = this.lockedThrough();
    if (frontier !== undefined && period <= frontier) {
      const mark = must(
        this.#s.closed.find((m) => m.period >= period),
        "covering close",
      );
      return { event: mark.event, replayed: true };
    }
    this.#append({
      type: "period-close",
      period,
      ...(opts.by !== undefined ? { by: opts.by } : {}),
      ...(opts.note !== undefined ? { note: opts.note } : {}),
    });
    return { event: must(this.#s.events[this.#s.events.length - 1], "event"), replayed: false };
  }

  /**
   * Reopen the latest closed month. A reason is required and the reopen is itself recorded in
   * the log, so a reopened month is visible forever.
   */
  reopen(period: string, opts: { reason: string; by?: string }): PeriodResult {
    this.#append({
      type: "period-reopen",
      period,
      reason: opts.reason,
      ...(opts.by !== undefined ? { by: opts.by } : {}),
    });
    return { event: must(this.#s.events[this.#s.events.length - 1], "event"), replayed: false };
  }

  /** The last locked month: it and everything before it is read-only. */
  lockedThrough(): string | undefined {
    return this.#s.closed[this.#s.closed.length - 1]?.period;
  }

  isLocked(dateOrPeriod: string): boolean {
    let p: string;
    if (isValidDate(dateOrPeriod)) p = periodOf(dateOrPeriod);
    else if (isValidPeriod(dateOrPeriod)) p = dateOrPeriod;
    else return fail("INVALID_INPUT", "expected a date (YYYY-MM-DD) or a month (YYYY-MM)");
    const f = this.lockedThrough();
    return f !== undefined && p <= f;
  }

  /** Every close and reopen, oldest first. */
  periodEvents(): readonly PeriodEvent[] {
    return this.#s.events.slice();
  }

  // -------------------------------------------------------------------------------------------
  // Balances

  /**
   * Balance of an account in its natural sign (positive means a normal balance: a debit for
   * assets and expenses, a credit for the rest). A header account rolls up its descendants.
   * With `asOf`, only entries dated on or before it count.
   */
  balance(accountId: string, opts: { asOf?: string } = {}): bigint {
    const acct = this.#s.accounts.get(accountId);
    if (!acct) fail("UNKNOWN_ACCOUNT", `no account ${accountId}`);
    let net = 0n;
    const ids = this.#leafIds(accountId);
    if (opts.asOf === undefined) {
      for (const id of ids) net += this.#s.net.get(id) ?? 0n;
    } else {
      if (!isValidDate(opts.asOf)) fail("INVALID_INPUT", "asOf must be a date, YYYY-MM-DD");
      const m = netByAccount(this.#s.entries, { to: opts.asOf });
      for (const id of ids) net += m.get(id) ?? 0n;
    }
    return NORMAL_SIDE[acct.type] === "debit" ? net : -net;
  }

  // -------------------------------------------------------------------------------------------
  // Integrity and export

  headHash(): string {
    return this.#s.head.hash;
  }

  /** The raw append-only log. */
  records(): readonly LedgerRecord[] {
    return this.#store.all();
  }

  /**
   * Re-verify the whole log from the store: sequence, links and hashes, that the engine's view
   * still matches the store, and that every entry balances in every currency.
   */
  verify(): IntegrityReport {
    const problems: string[] = [];
    const records = this.#store.all();
    const chain = verifyChain(records);
    if (!chain.ok) problems.push(`record ${chain.seq}: ${chain.reason}`);
    const storeHead = records[records.length - 1]?.hash ?? GENESIS_HASH;
    if (storeHead !== this.#s.head.hash || records.length !== this.#s.head.seq) {
      problems.push("the store no longer matches the state this ledger was built from");
    }
    const lookup = (id: string): Account | undefined => this.#s.accounts.get(id);
    for (const id of unbalancedEntries(this.#s.entries, lookup)) {
      problems.push(`entry ${id} does not balance`);
    }
    return {
      ok: problems.length === 0,
      recordCount: records.length,
      headHash: this.#s.head.hash,
      problems,
    };
  }

  /** The log as a snapshot file with a hash over its canonical content. */
  exportSnapshot(): string {
    return serializeSnapshot(buildSnapshot(this.#store.all()));
  }

  // -------------------------------------------------------------------------------------------
  // Internals: one rule set for live writes and for replay

  #leafIds(id: string): string[] {
    const kids = this.#s.children.get(id);
    if (!kids || kids.length === 0) return [id];
    return kids.flatMap((k) => this.#leafIds(k));
  }

  #now(): string {
    const d: unknown = this.#clock.now();
    if (!(d instanceof Date) || Number.isNaN(d.getTime())) {
      fail("INVALID_INPUT", "the clock returned an invalid time");
    }
    const at = d.toISOString();
    if (!IsoTimestamp.safeParse(at).success) fail("INVALID_INPUT", "the clock is out of range");
    return at;
  }

  /** Validate, seal, store and apply one record. Nothing changes if any step throws. */
  #append(candidate: unknown): LedgerRecord {
    const parsed = RecordBodySchema.safeParse(candidate);
    if (!parsed.success) fail("INVALID_INPUT", describeIssues(parsed.error));
    // A JSON round trip drops undefined keys, so the stored record is exactly what a file holds.
    const body = JSON.parse(JSON.stringify(parsed.data)) as RecordBody;
    this.#check(body);
    const rec = deepFreeze(sealRecord(this.#s.head, this.#now(), body));
    this.#store.append(rec);
    this.#apply(rec);
    return rec;
  }

  #replay(raw: LedgerRecord): void {
    const parsed = LedgerRecordSchema.safeParse(raw);
    if (!parsed.success) {
      fail("CORRUPT", `record ${String(raw?.seq)}: ${describeIssues(parsed.error)}`);
    }
    const rec = deepFreeze(parsed.data as LedgerRecord);
    if (rec.seq !== this.#s.head.seq + 1 || rec.prevHash !== this.#s.head.hash) {
      fail("CORRUPT", `record ${rec.seq} does not follow record ${this.#s.head.seq}`);
    }
    const { hash, ...rest } = rec;
    if (recordHash(rest) !== hash) fail("CORRUPT", `record ${rec.seq} fails its hash`);
    try {
      this.#check(bodyOf(rec));
    } catch (e) {
      if (e instanceof LedgerError) {
        fail("CORRUPT", `record ${rec.seq} breaks a ledger rule (${e.code}): ${e.message}`);
      }
      throw e;
    }
    this.#apply(rec);
  }

  #postBody(candidate: Omit<EntryBody, "idempotencyKey">, key: string | undefined): PostResult {
    const parsed = RecordBodySchema.safeParse({
      type: "entry",
      entry: { ...candidate, ...(key !== undefined ? { idempotencyKey: key } : {}) },
    });
    if (!parsed.success) fail("INVALID_INPUT", describeIssues(parsed.error));
    const body = parsed.data as EntryRecordBody;
    const replay = this.#findReplay(body.entry);
    if (replay) return { entry: replay, replayed: true };
    this.#append(body);
    return { entry: must(this.#s.entryById.get(body.entry.id), "posted entry"), replayed: false };
  }

  /** A retry of something already posted returns it; a clash with different content is an error. */
  #findReplay(e: EntryBody): PostedEntry | undefined {
    const s = this.#s;
    const payload = payloadKey(e);
    if (e.idempotencyKey !== undefined) {
      const prior = s.byKey.get(e.idempotencyKey);
      if (prior) {
        if (payloadKey(prior) === payload) return prior;
        fail(
          "IDEMPOTENCY_CONFLICT",
          `idempotency key ${e.idempotencyKey} was already used for a different entry`,
        );
      }
    }
    const sameId = s.entryById.get(e.id);
    if (sameId) {
      const sameKey = e.idempotencyKey === undefined || e.idempotencyKey === sameId.idempotencyKey;
      if (sameKey && payloadKey(sameId) === payload) return sameId;
      fail("DUPLICATE_ENTRY", `entry id ${e.id} already exists`);
    }
    return undefined;
  }

  #check(body: RecordBody): void {
    const s = this.#s;
    switch (body.type) {
      case "currency":
        if (s.currencies.has(body.code))
          fail("CURRENCY_CONFLICT", `${body.code} already registered`);
        return;
      case "account":
        return this.#checkAccount(body.account, false);
      case "account-status":
        if (!s.accounts.has(body.id)) fail("UNKNOWN_ACCOUNT", `no account ${body.id}`);
        return;
      case "entry":
        return this.#checkEntry(body.entry);
      case "period-close":
        return this.#checkClose(body.period);
      case "period-reopen":
        return this.#checkReopen(body.period);
    }
  }

  #checkAccount(a: Account, currencyWillBeRegistered: boolean): void {
    const s = this.#s;
    if (s.accounts.has(a.id)) fail("DUPLICATE_ACCOUNT", `account id ${a.id} already exists`);
    if (s.byCode.has(a.code)) fail("DUPLICATE_ACCOUNT", `account code ${a.code} already exists`);
    if (!currencyWillBeRegistered && !s.currencies.has(a.currency)) {
      fail("UNKNOWN_CURRENCY", `currency ${a.currency} is not registered`);
    }
    if (a.parent !== undefined) {
      const parent = s.accounts.get(a.parent);
      if (!parent) fail("CHART_RULE", `parent ${a.parent} does not exist`);
      if (parent.type !== a.type)
        fail("CHART_RULE", "a child must have the same type as its parent");
      if (parent.currency !== a.currency) {
        fail("CHART_RULE", "a child must have the same currency as its parent");
      }
      if (s.posted.has(parent.id)) {
        fail("CHART_RULE", `${parent.id} already has postings, so it cannot become a header`);
      }
      if (parent.role !== undefined)
        fail("CHART_RULE", "an fx-clearing account cannot have children");
    }
    if (a.role === "fx-clearing") {
      if (!BALANCE_SHEET_TYPES.includes(a.type)) {
        fail("CHART_RULE", "an fx-clearing account must be an asset, liability or equity account");
      }
      if (s.fxClearing.has(a.currency)) {
        fail("CHART_RULE", `${a.currency} already has an fx-clearing account`);
      }
    }
  }

  #checkEntry(e: EntryBody): void {
    const s = this.#s;
    if (s.entryById.has(e.id)) fail("DUPLICATE_ENTRY", `entry id ${e.id} already exists`);
    if (e.idempotencyKey !== undefined && s.byKey.has(e.idempotencyKey)) {
      fail("IDEMPOTENCY_CONFLICT", `idempotency key ${e.idempotencyKey} already used`);
    }
    const frontier = this.lockedThrough();
    if (frontier !== undefined && periodOf(e.date) <= frontier) {
      fail(
        "PERIOD_LOCKED",
        `${periodOf(e.date)} is closed; the books are locked through ${frontier}`,
      );
    }
    const totals = new Map<string, { debit: bigint; credit: bigint }>();
    const clearingTouched = new Set<string>();
    for (const line of e.lines) {
      const acct = s.accounts.get(line.account);
      if (!acct) fail("UNKNOWN_ACCOUNT", `no account ${line.account}`);
      if (this.isHeader(acct.id)) {
        fail("NOT_POSTABLE", `${acct.id} is a header account; post to one of its children`);
      }
      // A reversal may touch an account that was deactivated after the original was posted.
      if (!acct.active && e.reversesId === undefined) {
        fail("INACTIVE_ACCOUNT", `account ${acct.id} is inactive`);
      }
      const amount = BigInt(line.amountMinor);
      if (amount <= 0n || amount > MAX_AMOUNT_MINOR) {
        fail("INVALID_INPUT", "line amounts must be positive and at most 10^38 minor units");
      }
      const t = totals.get(acct.currency) ?? { debit: 0n, credit: 0n };
      if (line.side === "debit") t.debit += amount;
      else t.credit += amount;
      totals.set(acct.currency, t);
      if (acct.role === "fx-clearing") clearingTouched.add(acct.currency);
    }
    for (const [currency, t] of [...totals].sort(([x], [y]) => (x < y ? -1 : 1))) {
      if (t.debit !== t.credit) {
        const scale = this.currencyScale(currency);
        fail(
          "UNBALANCED",
          `${currency}: debits ${formatDecimal(t.debit, scale)} differ from credits ${formatDecimal(t.credit, scale)}`,
        );
      }
    }
    if (totals.size > 1) {
      // The trading-account method: each currency of the entry balances on its own and meets the
      // others only through that currency's clearing account.
      const missing = [...totals.keys()].filter((c) => !clearingTouched.has(c)).sort();
      if (missing.length > 0) {
        fail(
          "FX_CLEARING_REQUIRED",
          `an entry in several currencies needs a line on the fx-clearing account of each; missing: ${missing.join(", ")}`,
        );
      }
    }
    if (e.reversesId !== undefined) this.#checkReversal(e);
  }

  #checkReversal(e: EntryBody): void {
    const s = this.#s;
    const t = s.entryById.get(e.reversesId ?? "");
    if (!t) fail("UNKNOWN_ENTRY", `no entry ${String(e.reversesId)} to reverse`);
    if (s.reversedBy.has(t.id)) {
      fail(
        "ALREADY_REVERSED",
        `entry ${t.id} was already reversed by ${String(s.reversedBy.get(t.id))}`,
      );
    }
    if (e.date < t.date)
      fail("BAD_REVERSAL", "a reversal cannot be dated before the entry it reverses");
    const want = t.lines.map((l) => `${l.account}|${oppositeSide(l.side)}|${l.amountMinor}`).sort();
    const got = e.lines.map((l) => `${l.account}|${l.side}|${l.amountMinor}`).sort();
    if (want.length !== got.length || want.some((w, i) => w !== got[i])) {
      fail("BAD_REVERSAL", `entry is not the exact mirror of ${t.id}`);
    }
  }

  #checkClose(period: string): void {
    const frontier = this.lockedThrough();
    if (frontier !== undefined && period <= frontier) {
      fail("PERIOD_ORDER", `${period} is already locked through ${frontier}`);
    }
    for (const e of this.#s.entries) {
      const p = periodOf(e.date);
      if (p < period && (frontier === undefined || p > frontier)) {
        fail("PERIOD_ORDER", `${p} has entries and is not closed; close it before ${period}`);
      }
    }
  }

  #checkReopen(period: string): void {
    const top = this.#s.closed[this.#s.closed.length - 1];
    if (!top) fail("NOT_CLOSED", `${period} is not closed`);
    const latest = top.period;
    if (latest !== period) {
      if (period < latest)
        fail("PERIOD_ORDER", `reopen ${latest} first; periods reopen latest first`);
      fail("NOT_CLOSED", `${period} is not closed`);
    }
  }

  #apply(rec: LedgerRecord): void {
    const s = this.#s;
    switch (rec.type) {
      case "currency":
        s.currencies.set(rec.code, rec.scale);
        break;
      case "account": {
        const a = rec.account;
        s.accounts.set(a.id, a);
        s.byCode.set(a.code, a.id);
        if (a.parent !== undefined) {
          s.children.set(a.parent, [...(s.children.get(a.parent) ?? []), a.id]);
        }
        if (a.role === "fx-clearing") s.fxClearing.set(a.currency, a.id);
        this.#accountsCache = undefined;
        break;
      }
      case "account-status": {
        const a = must(s.accounts.get(rec.id), "account");
        s.accounts.set(rec.id, deepFreeze({ ...a, active: rec.active }));
        this.#accountsCache = undefined;
        break;
      }
      case "entry": {
        const e = rec.entry;
        const lines = e.lines.map((l) => ({
          account: l.account,
          side: l.side,
          amountMinor: BigInt(l.amountMinor),
          ...(l.memo !== undefined ? { memo: l.memo } : {}),
        }));
        const posted: PostedEntry = deepFreeze({
          id: e.id,
          date: e.date,
          memo: e.memo,
          lines,
          ...(e.reversesId !== undefined ? { reversesId: e.reversesId } : {}),
          ...(e.idempotencyKey !== undefined ? { idempotencyKey: e.idempotencyKey } : {}),
          meta: { ...e.meta },
          seq: rec.seq,
          postedAt: rec.at,
          hash: rec.hash,
        });
        s.entries.push(posted);
        s.entryById.set(posted.id, posted);
        if (posted.idempotencyKey !== undefined) s.byKey.set(posted.idempotencyKey, posted);
        if (posted.reversesId !== undefined) s.reversedBy.set(posted.reversesId, posted.id);
        for (const l of lines) {
          s.posted.add(l.account);
          const delta = l.side === "debit" ? l.amountMinor : -l.amountMinor;
          s.net.set(l.account, (s.net.get(l.account) ?? 0n) + delta);
        }
        break;
      }
      case "period-close": {
        const event: PeriodEvent = deepFreeze({
          seq: rec.seq,
          at: rec.at,
          hash: rec.hash,
          action: "close" as const,
          period: rec.period,
          ...(rec.by !== undefined ? { by: rec.by } : {}),
          ...(rec.note !== undefined ? { note: rec.note } : {}),
        });
        s.events.push(event);
        s.closed.push({ period: rec.period, event });
        break;
      }
      case "period-reopen": {
        const event: PeriodEvent = deepFreeze({
          seq: rec.seq,
          at: rec.at,
          hash: rec.hash,
          action: "reopen" as const,
          period: rec.period,
          ...(rec.by !== undefined ? { by: rec.by } : {}),
          note: rec.reason,
        });
        s.events.push(event);
        s.closed.pop();
        break;
      }
    }
    s.head = { seq: rec.seq, hash: rec.hash };
  }
}
