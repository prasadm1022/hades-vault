/**
 * Domain types and the zod schemas for everything that crosses a boundary: account definitions,
 * journal entries, the append-only records the store holds, and the snapshot file.
 *
 * Inside the engine amounts are bigint minor units. On the wire (records, snapshots, JSON tool
 * input) they are decimal strings, because JSON has no bigint.
 */
import { CurrencyCode, Id, IsoTimestamp, Sha256Hex } from "@hades/schemas";
import { z } from "zod";
import { isValidDate, isValidPeriod } from "./dates";
import { MAX_AMOUNT_MINOR } from "./money";
import { isSafeText } from "./text";

// ---------------------------------------------------------------------------------------------
// Chart of accounts

export const ACCOUNT_TYPES = ["asset", "liability", "equity", "income", "expense"] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

export type Side = "debit" | "credit";

/** The side on which each type of account normally carries its balance. */
export const NORMAL_SIDE: Readonly<Record<AccountType, Side>> = Object.freeze({
  asset: "debit",
  expense: "debit",
  liability: "credit",
  equity: "credit",
  income: "credit",
});

/** Account types that appear on the balance sheet (the others are in the income statement). */
export const BALANCE_SHEET_TYPES: readonly AccountType[] = ["asset", "liability", "equity"];

/**
 * `fx-clearing` marks the designated per-currency "trading account" that every foreign-exchange
 * entry must pass through (see Ledger.addAccount). At most one per currency.
 */
export type AccountRole = "fx-clearing";

export interface Account {
  readonly id: string;
  /** Human chart code such as "1000" or "4100.1"; unique across the chart. */
  readonly code: string;
  readonly name: string;
  readonly type: AccountType;
  readonly currency: string;
  /** Parent account id. A parent has the same type and currency as its children. */
  readonly parent?: string;
  readonly active: boolean;
  readonly role?: AccountRole;
}

const text = (max: number) => z.string().refine((s) => isSafeText(s, max), `unsafe or empty text`);

/** Ids leave room for the "rev:" prefix used by generated reversal ids. */
export const EntryId = Id.max(100);
export const AccountId = Id.max(100);
export const AccountCode = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/);
export const DateString = z.string().refine(isValidDate, "expected a real date, YYYY-MM-DD");
export const PeriodString = z.string().refine(isValidPeriod, "expected a month, YYYY-MM");

export const AccountSchema = z.strictObject({
  id: AccountId,
  code: AccountCode,
  name: text(200),
  type: z.enum(ACCOUNT_TYPES),
  currency: CurrencyCode,
  parent: AccountId.optional(),
  active: z.boolean(),
  role: z.literal("fx-clearing").optional(),
});

/** What callers pass to `addAccount`: `active` defaults to true. */
export const AccountInputSchema = AccountSchema.extend({ active: z.boolean().default(true) });
export type AccountInput = z.input<typeof AccountInputSchema>;

// ---------------------------------------------------------------------------------------------
// Journal entries

/** Meta values are flat JSON primitives; numbers must be safe integers, so no floats sneak in. */
export type MetaValue = string | number | boolean | null;
export const MetaSchema = z
  .record(
    z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
    z.union([
      z.string().refine((s) => s === "" || isSafeText(s, 1000), "unsafe text"),
      z.int(),
      z.boolean(),
      z.null(),
    ]),
  )
  .refine((o) => Object.keys(o).length <= 32, "at most 32 meta keys");

export const SideSchema = z.enum(["debit", "credit"]);

export interface NewLine {
  account: string;
  side: Side;
  /** Positive. The direction is `side`; there are no negative lines. */
  amountMinor: bigint;
  memo?: string;
}

/** An entry as the caller submits it. Posting adds seq, postedAt and hash. */
export interface NewEntry {
  id: string;
  /** Booking date, YYYY-MM-DD. Decides the period. */
  date: string;
  memo: string;
  lines: NewLine[];
  /** Set only on a reversal; must be an exact mirror of the entry it names. */
  reversesId?: string;
  meta?: Record<string, MetaValue>;
}

export const MAX_LINES = 1000;

const amountBig = z
  .bigint()
  .refine((n) => n > 0n && n <= MAX_AMOUNT_MINOR, "amount must be positive and at most 10^38");

export const NewLineSchema = z.strictObject({
  account: AccountId,
  side: SideSchema,
  amountMinor: amountBig,
  memo: text(200).optional(),
});

export const NewEntrySchema = z.strictObject({
  id: EntryId,
  date: DateString,
  memo: text(500),
  lines: z.array(NewLineSchema).min(2).max(MAX_LINES),
  reversesId: EntryId.optional(),
  meta: MetaSchema.optional(),
});

/** Decimal-string amount in minor units: positive, no leading zeros, at most 39 digits. */
const amountMinorString = z.string().regex(/^[1-9]\d{0,38}$/);

/** A line as JSON tool input: exactly one of `amount` (decimal, major units) or `amountMinor`. */
export const EntryInputLineSchema = z
  .strictObject({
    account: AccountId,
    side: SideSchema,
    amount: z.string().max(60).optional(),
    amountMinor: amountMinorString.optional(),
    memo: text(200).optional(),
  })
  .refine((l) => (l.amount === undefined) !== (l.amountMinor === undefined), {
    message: "give exactly one of amount (decimal) or amountMinor (integer string)",
  });

export const EntryInputSchema = z.strictObject({
  id: EntryId,
  date: DateString,
  memo: text(500),
  lines: z.array(EntryInputLineSchema).min(2).max(MAX_LINES),
  reversesId: EntryId.optional(),
  meta: MetaSchema.optional(),
});
export type EntryInput = z.input<typeof EntryInputSchema>;

export interface PostedLine {
  readonly account: string;
  readonly side: Side;
  readonly amountMinor: bigint;
  readonly memo?: string;
}

/** A posted entry. Deeply frozen: nothing in this package can change it after posting. */
export interface PostedEntry {
  readonly id: string;
  readonly date: string;
  readonly memo: string;
  readonly lines: readonly PostedLine[];
  readonly reversesId?: string;
  readonly idempotencyKey?: string;
  readonly meta: Readonly<Record<string, MetaValue>>;
  /** Position in the append-only log (shared with account and period records). */
  readonly seq: number;
  /** When the ledger's clock said it was posted. Not the booking date. */
  readonly postedAt: string;
  /** Hash of this record, chained to the previous one. */
  readonly hash: string;
}

// ---------------------------------------------------------------------------------------------
// The append-only log

export const GENESIS_HASH = "0".repeat(64);

const EntryBodyLineSchema = z.strictObject({
  account: AccountId,
  side: SideSchema,
  amountMinor: amountMinorString,
  memo: text(200).optional(),
});

export const EntryBodySchema = z.strictObject({
  id: EntryId,
  date: DateString,
  memo: text(500),
  lines: z.array(EntryBodyLineSchema).min(2).max(MAX_LINES),
  reversesId: EntryId.optional(),
  idempotencyKey: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
    .optional(),
  meta: MetaSchema,
});
export type EntryBody = z.infer<typeof EntryBodySchema>;

const bodies = {
  currency: z.strictObject({
    type: z.literal("currency"),
    code: CurrencyCode,
    scale: z.int().min(0).max(36),
  }),
  account: z.strictObject({ type: z.literal("account"), account: AccountSchema }),
  status: z.strictObject({
    type: z.literal("account-status"),
    id: AccountId,
    active: z.boolean(),
  }),
  entry: z.strictObject({ type: z.literal("entry"), entry: EntryBodySchema }),
  close: z.strictObject({
    type: z.literal("period-close"),
    period: PeriodString,
    by: text(100).optional(),
    note: text(500).optional(),
  }),
  reopen: z.strictObject({
    type: z.literal("period-reopen"),
    period: PeriodString,
    by: text(100).optional(),
    reason: text(500),
  }),
};

/** The typed payload of a record, before the engine seals it. */
export const RecordBodySchema = z.discriminatedUnion("type", [
  bodies.currency,
  bodies.account,
  bodies.status,
  bodies.entry,
  bodies.close,
  bodies.reopen,
]);
export type RecordBody = z.infer<typeof RecordBodySchema>;

const envelope = { seq: z.int().min(1), at: IsoTimestamp, prevHash: Sha256Hex, hash: Sha256Hex };

export const LedgerRecordSchema = z.discriminatedUnion("type", [
  bodies.currency.extend(envelope),
  bodies.account.extend(envelope),
  bodies.status.extend(envelope),
  bodies.entry.extend(envelope),
  bodies.close.extend(envelope),
  bodies.reopen.extend(envelope),
]);

/** One sealed record of the append-only log. JSON-safe and hashable as is. */
export type LedgerRecord = z.infer<typeof LedgerRecordSchema>;

export const SNAPSHOT_FORMAT = "hades.ledger.snapshot";

export const SnapshotSchema = z.strictObject({
  format: z.literal(SNAPSHOT_FORMAT),
  version: z.literal(1),
  /** sha256 of canonicalJson(records): changes if any byte of any record changes or moves. */
  contentHash: Sha256Hex,
  /** Hash of the last record (the chain head), or the genesis hash for an empty ledger. */
  headHash: Sha256Hex,
  recordCount: z.int().min(0),
  records: z.array(LedgerRecordSchema),
});
export type LedgerSnapshot = z.infer<typeof SnapshotSchema>;

// ---------------------------------------------------------------------------------------------
// Small helpers

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

/** Turn a zod failure into a short, value-free message: where it failed and why. */
export function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.length ? i.path.join(".") : "(input)"}: ${i.message}`)
    .join("; ");
}

// ---------------------------------------------------------------------------------------------
// Results and the read-only view reports are written against

export interface PeriodEvent {
  readonly seq: number;
  readonly at: string;
  readonly hash: string;
  readonly action: "close" | "reopen";
  readonly period: string;
  readonly by?: string;
  /** The note given when closing, or the reason given when reopening. */
  readonly note?: string;
}

export interface PostResult {
  readonly entry: PostedEntry;
  /** True when this call was a retry and the original entry was returned unchanged. */
  readonly replayed: boolean;
}

export interface PeriodResult {
  readonly event: PeriodEvent;
  readonly replayed: boolean;
}

export interface IntegrityReport {
  readonly ok: boolean;
  readonly recordCount: number;
  readonly headHash: string;
  readonly problems: readonly string[];
}

/** What the reports need from a ledger. `Ledger` implements it; tests can supply a fake. */
export interface LedgerView {
  /** All accounts, sorted by chart code. */
  accounts(): readonly Account[];
  /** All posted entries in posting order. */
  entries(): readonly PostedEntry[];
  /** Decimal places of a currency; throws for an unregistered currency. */
  currencyScale(currency: string): number;
  /** The last locked month, if any. */
  lockedThrough(): string | undefined;
  isLocked(dateOrPeriod: string): boolean;
  periodEvents(): readonly PeriodEvent[];
  /** Hash of the last record, or the genesis hash when the log is empty. */
  headHash(): string;
  verify(): IntegrityReport;
}
