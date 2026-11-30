/**
 * Draft-only records for the two places money touches the books from outside: an invoice that
 * arrives (invoice intake) and a payment someone has to make (payment draft).
 *
 * FINANCE ONLY DRAFTS. The user executes at the bank. Nothing in this package sends, schedules,
 * approves or executes a payment, and none of these records can say that it has been: a payment
 * draft is a document with the status "draft" for a person to read, approve in the vault console
 * (money is a reserved class and always needs a human-approved card) and carry out at their own
 * bank. When the person has done that they record the bank movement as an ordinary journal entry
 * that carries the draft's id in its meta; whether a draft is settled is derived from the ledger
 * (`settlementOf`), never from a flag anyone can set.
 *
 * Invoices come from outside the trust boundary (an email, a PDF, a model's reading of either), so
 * every field is validated, amounts are exact decimals, free text must be safe text, the stated
 * total must equal the lines, and a record from an outside source is marked `untrusted`.
 *
 * Payee bank details are deliberately not stored in a draft. A changed account number on an invoice
 * is the classic payment fraud; the person takes the details from a source they already trust, at
 * the bank, not from the document that asked for the money.
 *
 * Each record carries `contentHash`, the sha256 of its canonical JSON, so an approval card can bind
 * to exactly this content. It identifies content; it is not a signature.
 */
import { CurrencyCode, Id, Sha256Hex, canonicalJson, sha256Hex } from "@hades/schemas";
import { z } from "zod";
import { cmp } from "./dates";
import { fail } from "./errors";
import { MAX_AMOUNT_MINOR, formatDecimal, parseDecimal } from "./money";
import { csvRaw, csvRow, csvText, isSafeText, md } from "./text";
import {
  type EntryInput,
  type LedgerView,
  AccountId,
  DateString,
  deepFreeze,
  describeIssues,
} from "./types";

export const DRAFT_NOTICE =
  "DRAFT. Finance does not pay anyone. A person reviews this, approves it in the vault console and carries it out at the bank.";

const text = (max: number) => z.string().refine((s) => isSafeText(s, max), "unsafe or empty text");
const minor = z.string().regex(/^[1-9]\d{0,38}$/);
const minorOrZero = z.string().regex(/^(?:0|[1-9]\d{0,38})$/);
/** Leaves room for the `bill:` and `pay:` prefixes of the entries proposed from a draft. */
const DraftId = Id.max(90);
const ScaleSchema = z.int().min(0).max(36);

/** What the drafts need from a ledger: the decimal places of a currency and the chart. */
export type DraftContext = Pick<LedgerView, "accounts" | "currencyScale">;

/** Read a decimal string at a currency's scale without echoing what the document said. */
function amountOf(value: string, scale: number, field: string): bigint {
  try {
    return parseDecimal(value, scale);
  } catch {
    return fail("INVALID_INPUT", `${field} is not a plain decimal with at most ${scale} places`);
  }
}

function sealed<T extends object>(body: T): T & { contentHash: string } {
  return deepFreeze({ ...body, contentHash: sha256Hex(canonicalJson(body)) });
}

/** Parse a stored record, check it is the exact shape and that its hash still matches. */
function verifyRecord<S extends z.ZodType<{ contentHash: string }>>(
  schema: S,
  record: unknown,
  what: string,
): z.infer<S> {
  const parsed = schema.safeParse(record);
  if (!parsed.success) fail("INVALID_INPUT", `${what}: ${describeIssues(parsed.error)}`);
  const { contentHash, ...body } = parsed.data;
  if (sha256Hex(canonicalJson(body)) !== contentHash) {
    fail("DRAFT_TAMPERED", `${what} does not match its content hash`);
  }
  return deepFreeze(parsed.data);
}

// ---------------------------------------------------------------------------------------------
// Invoice intake

export const InvoiceSourceSchema = z.strictObject({
  /** `manual` is typed in by a person; the others arrive from outside the trust boundary. */
  kind: z.enum(["email", "upload", "manual"]),
  /** Where the original lives: a message id, a file name. Free text, never followed or fetched. */
  ref: text(300),
});

/** An invoice as read from a document: decimal amounts in major units. Untrusted. */
export const InvoiceIntakeInputSchema = z.strictObject({
  id: DraftId,
  supplier: text(200),
  invoiceNumber: text(64),
  issueDate: DateString,
  dueDate: DateString.optional(),
  currency: CurrencyCode,
  lines: z
    .array(
      z.strictObject({
        description: text(300),
        net: z.string().max(60),
        /** Tax on this line; "0" when none. */
        tax: z.string().max(60).default("0"),
        /** Suggested expense account id. The person confirms when booking. */
        account: AccountId.optional(),
      }),
    )
    .min(1)
    .max(200),
  /** The gross total printed on the document. Must equal the lines, so a misread line is caught. */
  statedTotal: z.string().max(60),
  source: InvoiceSourceSchema,
  note: text(500).optional(),
});
export type InvoiceIntakeInput = z.input<typeof InvoiceIntakeInputSchema>;

export const InvoiceIntakeSchema = z.strictObject({
  kind: z.literal("invoice-intake"),
  id: DraftId,
  status: z.literal("draft"),
  supplier: text(200),
  invoiceNumber: text(64),
  issueDate: DateString,
  dueDate: DateString.optional(),
  currency: CurrencyCode,
  scale: ScaleSchema,
  lines: z
    .array(
      z.strictObject({
        description: text(300),
        netMinor: minor,
        taxMinor: minorOrZero,
        account: AccountId.optional(),
      }),
    )
    .min(1)
    .max(200),
  netTotalMinor: minor,
  taxTotalMinor: minorOrZero,
  totalMinor: minor,
  source: InvoiceSourceSchema,
  /** True unless a person typed it in: the content came from outside the trust boundary. */
  untrusted: z.boolean(),
  note: text(500).optional(),
  contentHash: Sha256Hex,
});
export type InvoiceIntake = z.infer<typeof InvoiceIntakeSchema>;

/** Check the arithmetic of a record, whoever built it. */
function checkIntake(i: InvoiceIntake): void {
  const net = i.lines.reduce((s, l) => s + BigInt(l.netMinor), 0n);
  const tax = i.lines.reduce((s, l) => s + BigInt(l.taxMinor), 0n);
  if (
    net !== BigInt(i.netTotalMinor) ||
    tax !== BigInt(i.taxTotalMinor) ||
    net + tax !== BigInt(i.totalMinor) ||
    net + tax > MAX_AMOUNT_MINOR
  ) {
    fail("TOTAL_MISMATCH", "the totals of the invoice do not equal its lines");
  }
  if (i.untrusted !== (i.source.kind !== "manual")) {
    fail("INVALID_INPUT", "untrusted must be set exactly when the source is not manual");
  }
  if (i.dueDate !== undefined && i.dueDate < i.issueDate) {
    fail("INVALID_INPUT", "the due date is before the issue date");
  }
}

/**
 * Turn an invoice read from a document into an intake record. Rejects anything that does not add
 * up. The result is a draft: it is not posted, and nothing is owed or paid because of it.
 */
export function intakeInvoice(
  input: unknown,
  ctx: Pick<DraftContext, "currencyScale">,
): InvoiceIntake {
  const parsed = InvoiceIntakeInputSchema.safeParse(input);
  if (!parsed.success) fail("INVALID_INPUT", describeIssues(parsed.error));
  const d = parsed.data;
  const scale = ctx.currencyScale(d.currency);
  const lines = d.lines.map((l, n) => {
    const net = amountOf(l.net, scale, `lines.${n}.net`);
    const tax = amountOf(l.tax, scale, `lines.${n}.tax`);
    if (net <= 0n) fail("INVALID_INPUT", `lines.${n}.net must be positive`);
    if (tax < 0n) fail("INVALID_INPUT", `lines.${n}.tax must not be negative`);
    if (net > MAX_AMOUNT_MINOR || tax > MAX_AMOUNT_MINOR) {
      fail("INVALID_INPUT", `lines.${n} is larger than the engine accepts`);
    }
    return {
      description: l.description,
      netMinor: net.toString(),
      taxMinor: tax.toString(),
      ...(l.account !== undefined ? { account: l.account } : {}),
    };
  });
  const netTotal = lines.reduce((s, l) => s + BigInt(l.netMinor), 0n);
  const taxTotal = lines.reduce((s, l) => s + BigInt(l.taxMinor), 0n);
  const total = netTotal + taxTotal;
  if (total > MAX_AMOUNT_MINOR)
    fail("INVALID_INPUT", "the invoice total is larger than the engine accepts");
  const stated = amountOf(d.statedTotal, scale, "statedTotal");
  if (stated !== total) {
    fail(
      "TOTAL_MISMATCH",
      `the stated total ${formatDecimal(stated, scale)} differs from the lines, which add up to ${formatDecimal(total, scale)}`,
    );
  }
  const record = sealed({
    kind: "invoice-intake" as const,
    id: d.id,
    status: "draft" as const,
    supplier: d.supplier,
    invoiceNumber: d.invoiceNumber,
    issueDate: d.issueDate,
    ...(d.dueDate !== undefined ? { dueDate: d.dueDate } : {}),
    currency: d.currency,
    scale,
    lines,
    netTotalMinor: netTotal.toString(),
    taxTotalMinor: taxTotal.toString(),
    totalMinor: total.toString(),
    source: d.source,
    untrusted: d.source.kind !== "manual",
    ...(d.note !== undefined ? { note: d.note } : {}),
  });
  checkIntake(record);
  return record;
}

/** Re-check a stored or received intake record: shape, arithmetic and content hash. */
export function verifyInvoiceIntake(record: unknown): InvoiceIntake {
  const i = verifyRecord(InvoiceIntakeSchema, record, "invoice intake");
  checkIntake(i);
  return i;
}

export interface DuplicateMatch {
  readonly intake: InvoiceIntake;
  /** False when the supplier and number match but the amount differs: worth a closer look. */
  readonly sameAmount: boolean;
}

const fold = (s: string): string => s.normalize("NFKC").toLowerCase();
const supplierKey = (s: string): string => fold(s).replace(/\s+/g, " ").trim();
const numberKey = (s: string): string => fold(s).replace(/[^\p{L}\p{N}]/gu, "");

/** The earlier invoice with the same supplier and number, if any: the usual double-payment trap. */
export function findDuplicate(
  candidate: InvoiceIntake,
  existing: readonly InvoiceIntake[],
): DuplicateMatch | undefined {
  for (const e of existing) {
    if (e.id === candidate.id) continue;
    if (
      supplierKey(e.supplier) === supplierKey(candidate.supplier) &&
      numberKey(e.invoiceNumber) === numberKey(candidate.invoiceNumber)
    ) {
      return {
        intake: e,
        sameAmount: e.currency === candidate.currency && e.totalMinor === candidate.totalMinor,
      };
    }
  }
  return undefined;
}

/**
 * The journal entry that would book this invoice as a bill: expense (or the suggested account)
 * and tax debited, accounts payable credited. It is a proposal as plain JSON for `postJson`;
 * building it posts nothing.
 */
export function proposeBillEntry(
  intake: unknown,
  accounts: { payable: string; tax: string; expense: string },
): EntryInput {
  const i = verifyInvoiceIntake(intake);
  const debits = new Map<string, bigint>();
  for (const l of i.lines) {
    const account = l.account ?? accounts.expense;
    debits.set(account, (debits.get(account) ?? 0n) + BigInt(l.netMinor));
  }
  const lines: EntryInput["lines"] = [...debits]
    .sort(([a], [b]) => cmp(a, b))
    .map(([account, amount]) => ({
      account,
      side: "debit" as const,
      amountMinor: amount.toString(),
    }));
  if (BigInt(i.taxTotalMinor) > 0n) {
    lines.push({ account: accounts.tax, side: "debit", amountMinor: i.taxTotalMinor });
  }
  lines.push({ account: accounts.payable, side: "credit", amountMinor: i.totalMinor });
  return {
    id: `bill:${i.id}`,
    date: i.issueDate,
    memo: `Invoice ${i.invoiceNumber} from ${i.supplier}`,
    lines,
    meta: { intake: i.id },
  };
}

// ---------------------------------------------------------------------------------------------
// Payment drafts

export const PaymentDraftInputSchema = z.strictObject({
  id: DraftId,
  payee: text(200),
  /** What the payee sees on the transfer: the invoice number, an order number. */
  reference: text(140),
  currency: CurrencyCode,
  /** Decimal, major units. */
  amount: z.string().max(60),
  dueDate: DateString.optional(),
  /** The ledger account the money would leave, for example the bank account's id. */
  payFromAccount: AccountId,
  /** The invoice intake this pays, if any. */
  invoice: DraftId.optional(),
  note: text(500).optional(),
});
export type PaymentDraftInput = z.input<typeof PaymentDraftInputSchema>;

export const PaymentDraftSchema = z.strictObject({
  kind: z.literal("payment-draft"),
  id: DraftId,
  status: z.literal("draft"),
  /** A person, at the bank. There is no other way a draft is carried out. */
  execution: z.literal("manual-at-bank"),
  approval: z.literal("human-required"),
  payee: text(200),
  reference: text(140),
  currency: CurrencyCode,
  scale: ScaleSchema,
  amountMinor: minor,
  dueDate: DateString.optional(),
  payFromAccount: AccountId,
  invoice: DraftId.optional(),
  note: text(500).optional(),
  contentHash: Sha256Hex,
});
export type PaymentDraft = z.infer<typeof PaymentDraftSchema>;

/** Draft a payment. Checks the amount, the currency and that the pay-from account can hold it. */
export function draftPayment(input: unknown, ctx: DraftContext): PaymentDraft {
  const parsed = PaymentDraftInputSchema.safeParse(input);
  if (!parsed.success) fail("INVALID_INPUT", describeIssues(parsed.error));
  const d = parsed.data;
  const scale = ctx.currencyScale(d.currency);
  const amount = amountOf(d.amount, scale, "amount");
  if (amount <= 0n || amount > MAX_AMOUNT_MINOR) {
    fail("INVALID_INPUT", "amount must be positive and at most 10^38 minor units");
  }
  const accounts = ctx.accounts();
  const from = accounts.find((a) => a.id === d.payFromAccount);
  if (!from) fail("UNKNOWN_ACCOUNT", `no account ${d.payFromAccount}`);
  if (!from.active) fail("INACTIVE_ACCOUNT", `account ${from.id} is inactive`);
  if (accounts.some((a) => a.parent === from.id)) {
    fail("NOT_POSTABLE", `${from.id} is a header account; pay from one of its children`);
  }
  if (from.currency !== d.currency) {
    fail("INVALID_INPUT", `account ${from.id} holds ${from.currency}, not ${d.currency}`);
  }
  return sealed({
    kind: "payment-draft" as const,
    id: d.id,
    status: "draft" as const,
    execution: "manual-at-bank" as const,
    approval: "human-required" as const,
    payee: d.payee,
    reference: d.reference,
    currency: d.currency,
    scale,
    amountMinor: amount.toString(),
    ...(d.dueDate !== undefined ? { dueDate: d.dueDate } : {}),
    payFromAccount: d.payFromAccount,
    ...(d.invoice !== undefined ? { invoice: d.invoice } : {}),
    ...(d.note !== undefined ? { note: d.note } : {}),
  });
}

/** Draft the payment of a verified intake record, for the full amount of the invoice. */
export function draftPaymentForInvoice(
  intake: unknown,
  opts: { id: string; payFromAccount: string; dueDate?: string; note?: string },
  ctx: DraftContext,
): PaymentDraft {
  const i = verifyInvoiceIntake(intake);
  const dueDate = opts.dueDate ?? i.dueDate;
  return draftPayment(
    {
      id: opts.id,
      payee: i.supplier,
      reference: i.invoiceNumber,
      currency: i.currency,
      amount: formatDecimal(BigInt(i.totalMinor), i.scale),
      ...(dueDate !== undefined ? { dueDate } : {}),
      payFromAccount: opts.payFromAccount,
      invoice: i.id,
      ...(opts.note !== undefined ? { note: opts.note } : {}),
    },
    ctx,
  );
}

/** Re-check a stored or received payment draft: shape and content hash. */
export function verifyPaymentDraft(record: unknown): PaymentDraft {
  return verifyRecord(PaymentDraftSchema, record, "payment draft");
}

/**
 * The journal entry to post after a person has made the payment at the bank: payables debited,
 * the pay-from account credited, linked to the draft by `meta["payment-draft"]`. `date` is the
 * day the money left the bank, which only the person knows. Building it posts nothing.
 */
export function proposePaymentEntry(
  draft: unknown,
  opts: { payable: string; date: string },
): EntryInput {
  const d = verifyPaymentDraft(draft);
  if (!DateString.safeParse(opts.date).success) fail("INVALID_INPUT", "date must be YYYY-MM-DD");
  return {
    id: `pay:${d.id}`,
    date: opts.date,
    memo: `Payment ${d.reference} to ${d.payee}`,
    lines: [
      { account: opts.payable, side: "debit", amountMinor: d.amountMinor },
      { account: d.payFromAccount, side: "credit", amountMinor: d.amountMinor },
    ],
    meta: { "payment-draft": d.id },
  };
}

export type Settlement =
  | { readonly status: "draft" }
  | { readonly status: "settled"; readonly entryId: string; readonly date: string }
  | { readonly status: "mismatch"; readonly entryId: string; readonly reason: string };

/**
 * Whether the books show this draft as carried out. Derived from the ledger: an entry whose meta
 * names the draft, credits the pay-from account with exactly the drafted amount and has not been
 * reversed. Anything else that names the draft is a `mismatch` for a person to look at, including
 * two entries naming the same draft (a possible double payment).
 */
export function settlementOf(view: Pick<LedgerView, "entries">, draft: unknown): Settlement {
  const d = verifyPaymentDraft(draft);
  const entries = view.entries();
  const reversed = new Set(
    entries.flatMap((e) => (e.reversesId !== undefined ? [e.reversesId] : [])),
  );
  const named = entries.filter((e) => e.meta["payment-draft"] === d.id && !reversed.has(e.id));
  const first = named[0];
  if (!first) return { status: "draft" };
  if (named.length > 1) {
    return {
      status: "mismatch",
      entryId: first.id,
      reason: `${named.length} entries name this draft: ${named.map((e) => e.id).join(", ")}`,
    };
  }
  const credit = first.lines.filter((l) => l.side === "credit");
  const ok =
    credit.length === 1 &&
    credit[0]?.account === d.payFromAccount &&
    credit[0]?.amountMinor.toString() === d.amountMinor;
  return ok
    ? { status: "settled", entryId: first.id, date: first.date }
    : {
        status: "mismatch",
        entryId: first.id,
        reason: `the entry does not credit ${d.payFromAccount} with exactly ${formatDecimal(BigInt(d.amountMinor), d.scale)} ${d.currency}`,
      };
}

// ---------------------------------------------------------------------------------------------
// The payment run sheet: what a person works from at the bank

export interface PaymentRun {
  readonly markdown: string;
  readonly csv: string;
}

const byDue = (a: PaymentDraft, b: PaymentDraft): number =>
  cmp(a.dueDate ?? "9999-99-99", b.dueDate ?? "9999-99-99") || cmp(a.id, b.id);

/**
 * A deterministic sheet of drafts, earliest due first, for a person to review and execute at the
 * bank. With a ledger view each row shows whether the books already record it. The sheet opens
 * with the draft notice and has no timestamps. Totals cover drafts not yet settled.
 */
export function renderPaymentRun(
  drafts: readonly unknown[],
  opts: { view?: Pick<LedgerView, "entries"> } = {},
): PaymentRun {
  const list = drafts.map(verifyPaymentDraft).sort(byDue);
  const seen = new Set<string>();
  for (const d of list) {
    if (seen.has(d.id)) fail("INVALID_INPUT", `draft ${d.id} appears twice in the run`);
    seen.add(d.id);
  }
  const status = (d: PaymentDraft): Settlement =>
    opts.view ? settlementOf(opts.view, d) : { status: "draft" };
  const totals = new Map<string, { scale: number; minor: bigint }>();
  for (const d of list) {
    if (status(d).status === "settled") continue;
    const t = totals.get(d.currency) ?? { scale: d.scale, minor: 0n };
    t.minor += BigInt(d.amountMinor);
    totals.set(d.currency, t);
  }
  const totalText =
    [...totals]
      .sort(([a], [b]) => cmp(a, b))
      .map(([c, t]) => `${md(c)} ${formatDecimal(t.minor, t.scale, { group: true })}`)
      .join("; ") || "none";

  const L: string[] = ["# Payment run (draft)", "", `> ${DRAFT_NOTICE}`, ""];
  L.push(`- Drafts: ${list.length}`, `- Still to pay: ${totalText}`, "");
  L.push(
    "| Due | Draft | Payee | Reference | Amount | Currency | Pay from | Status | Content hash |",
  );
  L.push("| --- | --- | --- | --- | ---: | --- | --- | --- | --- |");
  for (const d of list) {
    const s = status(d);
    L.push(
      `| ${d.dueDate ?? ""} | ${md(d.id)} | ${md(d.payee)} | ${md(d.reference)} | ${formatDecimal(BigInt(d.amountMinor), d.scale, { group: true })} | ${md(d.currency)} | ${md(d.payFromAccount)} | ${s.status} | \`${d.contentHash.slice(0, 16)}\` |`,
    );
  }
  L.push(
    "",
    "Review each line against the invoice, approve it in the vault console, then carry it out at the bank. Finance never moves money.",
    "",
  );

  const rows = list.map((d) =>
    csvRow([
      csvRaw(d.id),
      d.dueDate ?? "",
      csvText(d.payee),
      csvText(d.reference),
      csvRaw(d.currency),
      formatDecimal(BigInt(d.amountMinor), d.scale),
      csvRaw(d.payFromAccount),
      d.invoice ? csvRaw(d.invoice) : "",
      status(d).status,
      d.contentHash,
    ]),
  );
  const csv = `${[
    csvRow([
      "draft_id",
      "due_date",
      "payee",
      "reference",
      "currency",
      "amount",
      "pay_from_account",
      "invoice",
      "status",
      "content_hash",
    ]),
    ...rows,
  ].join("\n")}\n`;
  return { markdown: L.join("\n"), csv };
}
