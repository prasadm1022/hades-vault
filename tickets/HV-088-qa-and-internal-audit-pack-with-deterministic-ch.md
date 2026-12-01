---
id: HV-088
title: QA and Internal Audit pack with deterministic checks
phase: P4
epic: packs
area: packages/packs
status: done
priority: p1
depends_on:
  - HV-057
  - HV-017
---

## Goal

Auditor, eval re-runner and ledger auditor. Audit runs as deterministic vault checks the core cannot change.

## Acceptance criteria

- [x] Checks: audit chain verifies, every external write has a receipt, budget invariants hold, ledger balances
- [x] `hades audit check` runs them and exits non-zero on failure (8 a check failed, 9 a check could not run)
- [x] The core has no tool that edits these checks

## Notes

`hades audit check` (packages/cli: `src/auditcheck.ts`, `src/cmd/misc.ts`, 11 tests in `test/audit-check.test.ts`) builds the sources from the real vault in the configured home and calls `runAuditChecks`: the chain is `vault.audit.verifyChain` (with `--anchor`), the external writes and receipts are projected from the log's `gateway.allow`, `receipt.minted` and `receipt.consumed` entries, the budgets come from the org store (`<home>/org.sqlite`, read only, never created), the ledger from a finance snapshot (`<home>/ledger.json`, verified by `Ledger.fromSnapshot`; absent means no books). vaultd's own `receiptCoverage` runs over the same entries and its problems are added to the receipts check (it can only make that check stricter). Exit codes: 0 only when `auditExitCode` is 0, 8 when any check failed, 9 when none failed but one could not run (an unreadable ledger, a vault that cannot be opened); a wrong passphrase is 5 as for `audit verify`. `--json` prints the report plus the coverage and what was looked at. The command has no flag to skip, select or add a check (tested: `--only`, `--skip` are usage errors).

Earlier notes, still true of the pack: `runAuditChecks(sources, now)`, `auditExitCode(report)` and `formatAuditReport` are tested for the exit codes (`test/audit.test.ts`).

- Checks (`src/audit.ts`, plain code, no model, no network): the audit hash chain verifies; every external write has one receipt that matches its tool and arguments and was consumed once, and no receipt was consumed without a write; every budget envelope keeps its invariants (spent within allocated, whole minor units, same currency, net moves within the 20% monthly limit, using `MONTHLY_NET_LIMIT_BPS` from `@hades/org`); the ledger balances in every currency. A source that throws or returns nonsense makes its check `error`, which fails the audit.
- The sources are ports (`AuditSources`) so the code in `src` imports no vault, org or finance code. Second pass: `test/qa-audit.test.ts` runs the four checks against the real `AuditLog` chain of `@hades/vault` (an honest chain passes, an exported chain with one entry changed fails at that entry) and the real ledger of `@hades/finance` (its trial balance balances in every currency), with exit codes 0 and 1. The gateway's receipts and org's budget envelopes are now wired by the CLI from the real audit log and org store (see above).
- No way to change a check from the packs: the list of checks is frozen, the function takes no selection or options, and a test fails if any role or skill in any pack holds an `audit.*` tool other than `audit.run`, `audit.ledger`, `audit.eval-rerun` and `audit.report`, or one whose name says edit, configure, skip or waive. The runtime's built-in tool catalog was not audited for such a tool.
- Auditor, eval re-runner and ledger auditor are three skills of the one `auditor` role, because the QA roster in `@hades/org` has a single audit role. The department can veto; `engine.test.ts` shows the pack's SOPs stop under a veto until the user overrides.
- Gaps: the checks run in the `hades` process (it unlocks the vault with the passphrase for the length of the check), not inside `vaultd`; vaultd has no route that runs them. Nothing in this repository writes `<home>/ledger.json` yet, so the ledger check passes with "no ledger snapshot" until a finance workflow exports one. The tools `audit.*` are names inside the ceiling that nothing implements yet. Nothing runs `audit check` on a schedule (use cron or a systemd timer with `--passphrase-stdin`).

## Progress

- 2026-11-30 partial: Deterministic checks and exit code done and tested; the hades audit command is in the CLI
- 2026-12-01 partial: Audit checks run against the real chain and ledger; hades audit is CLI work
- 2026-12-01 in-progress
- 2026-12-01 done: hades audit check wired to the real vault, org store and ledger snapshot; exit 8 failed, 9 could not run
