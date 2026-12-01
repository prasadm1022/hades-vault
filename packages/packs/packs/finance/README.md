# Finance pack

Accounting, FP&A, spend control and tax for one `accountant` role. Finance keeps the books and
**drafts** payments. It never makes one: the CEO approves a draft in the vault console and carries
it out at their own bank. Not accounting or tax advice; pre-release, no external review.

| Part   | What                                                                                                                                                                                                                                              |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Role   | `accountant` (accounting, FP&A, spend control and tax are skills of this one role: the Finance roster in `@hades/org` is `project-manager`, `accountant`, `reviewer`)                                                                             |
| SOPs   | `invoice-intake` (department default, `.bookkeeping`, `.invoice-intake`), `payment-run` (`.payments`), `monthly-close` (`.reporting`, `.close`), `weekly-spend-review` (`.spend-review`), `cash-forecast` (`.forecast`), `tax-prep` (`.tax-prep`) |
| Skills | `invoice-intake`, `payment-drafts`, `monthly-close`, `weekly-spend-review`, `cash-forecast`, `tax-prep`                                                                                                                                           |

The skills use the concepts of `@hades/finance`: the double-entry ledger, invoice intake records,
payment drafts, `settlementOf`, and the close pack with its six checks. A test reads the skill text
and fails if a function or check id it names is not exported by that package.

## Drafts only, and money is a reserved class

- The Finance ceiling is `ledger.*`, `payments.draft` and `fs.*`, each read and write-local, and
  lists **no reserved class**. A role template may not ask for `money` (the loader refuses it), and a
  ticket cannot plan it (`inferActionClasses` leaves it out for Finance). The only payments tool a
  role holds is `payments.draft`, class `read` and `write-local`: it writes a record whose status is
  `draft`, whose execution is `manual-at-bank` and whose approval is `human-required`.
- Any tool that would move money (a payment send, a bank transfer, a refund, a charge) is class
  `money`: a reserved class that always needs a human-approved card and a single-use receipt
  bound to its exact arguments (invariants 3 and 4). No such tool is named in any role or skill,
  and `test/finance.test.ts` shows each such name is refused for this department with the `money`
  class, and with any other class.
- A payment run is a document. The CEO approves each draft, takes the payee's bank details from a
  source they already trust (a draft carries none, because a changed account number on an invoice is
  the classic payment fraud) and pays at the bank. Whether a draft is settled is derived from the
  ledger, from a bank movement entry the CEO's information produced, never from a flag.
- Invoices arrive from outside the trust boundary. Intake marks them `untrusted`, and the skills
  keep them drafts until a person confirms them in the ticket.

## Weekly cloud and AI spend review

`weekly-spend-review` is read-only: totals by vendor and category per currency, change against the
previous four weeks and the budget, new vendors, repeated charges, idle seats, and the AI spend by
task type when the export allows it. Every figure cites its ledger query or export file.
Operations' `cloud-hygiene-sweep` looks at the resources; Finance looks at the money.

## Tools the pack assumes

`ledger.read`, `ledger.close-pack` (read); `ledger.invoice.intake`, `ledger.entry.propose`,
`ledger.post` (write-local; `ledger.post` is capped at 40 calls per run); `payments.draft` (read,
write-local); `fs.read`, `fs.list`, `fs.search`, `fs.write`. None of the `ledger.*` or `payments.*`
tools exists in the runtime yet; `@hades/finance` is the engine they would call. A tool that is
absent is unavailable to the run, never a wider grant.

## What is real and what is simulated

Real: the data, the loader checks, the SOPs through the real SOP engine on a scripted executor, and
the tie to `@hades/finance` (skill text against its exports and its close checks). Simulated or
absent: any model behaviour, the tools above, and everything outside the ledger (bank, tax
authority, cost exports).

## Known gaps

- **No scheduler.** The weekly spend review and the monthly close run when a ticket for them is
  opened. Nothing opens it every week.
- **No tool for the CEO to post or close.** Closing a period and recording a bank movement are the
  CEO's, and no CLI command for them exists yet.
- **`ledger.post` writes real entries from a run that read outside documents.** The skills say to
  post only what a person typed or confirmed, and the review stage looks for anything else; nothing
  in the runtime enforces it. Entries are append-only and corrected by reversal.
- **Tax and jurisdiction rules are not modelled.** An external tax professional is an assumption,
  not simulated.
- **The built-in verify gate is a test run.** The loader treats ledger tools as able to produce
  one (`src/evidence.ts`), because the close checks are deterministic checks; Finance has no `exec`
  tool.

## Decisions

- **One role.** The roster fixes the roles. Accounting, FP&A, spend control and tax are skills, so
  every skill runs with the same narrow hands.
- **Narrower than the ceiling.** The role holds `fs.read`, `fs.list`, `fs.search` and `fs.write`
  instead of `fs.*`.
- **A review reads files, not the ledger.** The generic `reviewer` hired into Finance loses every
  tool the ceiling does not cover, so it checks the saved drafts and close files against the
  source documents rather than querying the ledger.
