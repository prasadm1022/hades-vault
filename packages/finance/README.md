# @hades/finance

A double-entry ledger, the reports built on it, a monthly close pack, and draft-only records for
invoices and payments. It is a bookkeeping engine. **It never moves money**: nothing in this
package sends, schedules, approves or executes a payment, and it has no network, file or process
access to do so with.

Status: pre-release, no external review. Not accounting or tax advice, and not a replacement for an
accountant. Do not describe it as production-ready.

Tickets: HV-085 (ledger engine), HV-086 (reports and close pack).

## What it does

- **Ledger** (`Ledger`): accounts, journal entries, balances, reversals, period close and reopen,
  multi-currency with explicit FX clearing, idempotent posting, snapshot export and import.
- **Reports**: `trialBalance`, `incomeStatement`, `balanceSheet`, `accountLedger`. One section per
  currency; currencies are never converted or added together.
- **Close pack**: `buildClosePack(ledger, "2026-10")`, then `renderCloseMarkdown`, `renderCloseCsv`
  or `closePackFiles` (`close-2026-10.md` and six `close-2026-10-<section>.csv`). It carries the
  statements, the movement of every account, the month's journal and six checks:
  `TRIAL_BALANCE_ZERO`, `BALANCE_SHEET_EQUATION`, `NO_UNBALANCED_ENTRIES`, `LEDGER_INTEGRITY`,
  `ROLL_FORWARD`, `PERIOD_LOCKED`. Each check prints the figures it compared.
- **Drafts** (`intakeInvoice`, `findDuplicate`, `proposeBillEntry`, `draftPayment`,
  `draftPaymentForInvoice`, `proposePaymentEntry`, `settlementOf`, `renderPaymentRun`): records a
  person reads. See "Drafts only" below.

```ts
import { Ledger, smallBusinessChart, buildClosePack, closePackFiles } from "@hades/finance";

const ledger = new Ledger({ clock });
for (const a of smallBusinessChart()) ledger.addAccount(a);
ledger.postJson(
  {
    id: "je-1",
    date: "2026-10-01",
    memo: "Owner contribution",
    lines: [
      { account: "bank", side: "debit", amount: "20000.00" },
      { account: "capital", side: "credit", amount: "20000.00" },
    ],
  },
  { idempotencyKey: "import-2026-10-01-1" },
);
ledger.closePeriod("2026-10");
const files = closePackFiles(buildClosePack(ledger, "2026-10")); // deterministic text, no clock
```

## Rules the engine enforces

| Rule                         | How                                                                                                                                                                                                     | Tests                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Exact money                  | Amounts are `bigint` minor units. Untrusted input is a decimal string read at the currency's scale (`parseDecimal`), and excess precision is refused, never rounded.                                    | `money.test.ts`, `invariants.test.ts`       |
| Every entry balances         | Debits equal credits in each currency, or the entry is refused and leaves no trace. Single-sided entries and zero or negative lines are refused.                                                        | `ledger.test.ts`, `ledger.property.test.ts` |
| Trial balance is zero        | Property tests at every date; assets = liabilities + equity + current earnings.                                                                                                                         | `ledger.property.test.ts`                   |
| Immutable entries            | Entries are deep-frozen, copies are handed out, and the engine has no update or delete. A correction is a reversal that must be the exact mirror of the original.                                       | `ledger.test.ts` (immutability, reversals)  |
| Reversal restores balances   | Posting then reversing leaves every balance where it was; the original stays visible; a second reversal is refused; a reversal can be reversed.                                                         | `ledger.property.test.ts`                   |
| Locked periods               | `closePeriod("2026-10")` locks that month and every earlier month. Posting into a locked month, or dating a reversal there, is refused. Closes go in order.                                             | `ledger.test.ts`, `closepack.test.ts`       |
| Reopen is explicit           | `reopen(period, { reason })` needs a reason, goes latest first, and stays in the log forever.                                                                                                           | `ledger.test.ts`                            |
| Idempotency keys             | Same key and same content returns the original (`replayed: true`); same key with different content is an error; keys survive a snapshot round trip.                                                     | `ledger.test.ts`, `ledger.property.test.ts` |
| FX through clearing accounts | An entry that spans currencies must pass through each currency's designated `fx-clearing` account, so no conversion is implicit and each currency balances alone.                                       | `ledger.test.ts`, `ledger.property.test.ts` |
| Tamper-evident log           | Each record carries `prevHash` and `hash` over its canonical JSON. A snapshot adds a content hash, record count and head hash. Any edit, drop, swap or duplicate is caught on import and by `verify()`. | `ledger.property.test.ts`                   |
| Deterministic output         | The close pack is a pure function of the log and the month: no timestamps, no locale, no random. Golden files under `test/golden` are reviewed text.                                                    | `closepack.test.ts`                         |
| Safe output                  | Free text is refused if it holds control, zero-width or direction characters. Markdown cells are escaped and CSV cells are neutralised against formulas.                                                | `closepack.test.ts`                         |

## Drafts only

Finance records what happened and drafts what a person might do. Invoices arrive from outside the
trust boundary (an email, a PDF, a model reading either), so intake validates every field, uses
exact decimals, requires the stated total to equal the lines and marks the record `untrusted`
unless a person typed it.

A payment draft has `status: "draft"`, `execution: "manual-at-bank"` and
`approval: "human-required"` as literals, so no record can claim to be sent or approved. It is a
document for a person to read, approve in the vault console (money is a reserved class and always
needs a human-approved card) and carry out at their own bank. Payee bank details are deliberately
not stored: a changed account number on an invoice is the classic payment fraud, so the person
takes details from a source they already trust.

Whether a draft is settled is derived from the ledger by `settlementOf`: an entry whose meta names
the draft, credits the pay-from account with exactly the drafted amount and has not been reversed.
Anything else naming the draft, including two entries, is reported as `mismatch`. Each record has a
`contentHash` (sha256 of its canonical JSON) so an approval card can bind to exactly this content.
It identifies content; it is not a signature.

`invariants.test.ts` reads the source and fails if the package imports anything beyond `zod`,
`@hades/schemas` and its own modules, touches the network, files, processes or randomness, or does
floating-point arithmetic. `drafts.test.ts` fails if the package exports anything named like
send, execute, approve, schedule, wire or release.

## What is real and what is simulated

Real: everything above, in memory, with a pluggable `LedgerStore` (`MemoryLedgerStore` is the only
implementation). Snapshots are plain JSON text.

Simulated or absent:

- **No persistence layer.** A caller keeps the snapshot (or implements `LedgerStore`) itself. The
  vault SQLite store is not wired.
- **The hash chain has no key.** Someone who can rewrite the whole log and recompute every hash can
  forge a history. Anchor `headHash` somewhere they cannot reach, such as the vault audit log. That
  anchoring is not done here.
- **No bank, no payment rail, no connector.** By design. Bank movements are recorded by a person
  as ordinary entries after the fact.
- **No FX rates.** The engine records the two legs of a conversion; it does not know a rate, and
  it does not revalue balances.
- **No tax logic.** VAT is just accounts and amounts supplied by the caller.
- **No multi-entity, budgets, accrual schedules, depreciation or bank reconciliation.**
- The sample books (`buildSampleLedger`, October 2026, USD) are a worked example, not real data.

## Decisions

- **Clean-room.** Written from accounting principles; no code was copied or ported from any other
  ledger project, and the reference-only source named in HV-085 was not used. Nothing here is under
  `third_party/`. This is an attestation, not something a tool can check.
- **Log first.** State is derived by replaying an append-only log, and live writes and replay run
  the same checks, so a store or snapshot cannot carry in what a live write would refuse.
- **Closing a month locks it and everything before it**, even months that were never closed. A
  correction to a locked month is a reversal dated after the lock, or an explicit recorded reopen.
- **Errors carry a stable `code`** (`LedgerError`) and never echo free text, only ids and amounts,
  so a message is safe to show to a model or put in a log.
- **Text is refused, not cleaned**, when it carries invisible or direction characters, and surrounding
  whitespace is refused too. An invoice with a padded supplier name fails intake instead of being
  silently altered. `sanitizeText` exists for callers who want to clean text first.
- **A currency the ledger has never seen is `UNKNOWN_CURRENCY`**, separate from `INVALID_INPUT` for
  an account that holds another currency.

## Running the tests

```
npm run typecheck -- finance
npx vitest run packages/finance
npx eslint packages/finance && npx prettier --check packages/finance
```

The tests use fake clocks and no network. The close-pack goldens in `test/golden` are reviewed
text: if a change moves them, read the diff before accepting it.
