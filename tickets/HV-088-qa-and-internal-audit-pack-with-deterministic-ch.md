---
id: HV-088
title: QA and Internal Audit pack with deterministic checks
phase: P4
epic: packs
area: packages/packs
status: partial
priority: p1
depends_on:
  - HV-057
  - HV-017
---

## Goal

Auditor, eval re-runner and ledger auditor. Audit runs as deterministic vault checks the core cannot change.

## Acceptance criteria

- [x] Checks: audit chain verifies, every external write has a receipt, budget invariants hold, ledger balances
- [ ] `hades audit` runs them and exits non-zero on failure
- [x] The core has no tool that edits these checks

## Notes

Partial: the second criterion is not met. `hades audit` is a CLI command and `packages/cli` is not part of this work, so no command runs the checks yet. What exists is the part it needs: `runAuditChecks(sources, now)`, `auditExitCode(report)` (0 only when all four checks ran and passed, 1 otherwise) and `formatAuditReport`, tested for the exit codes (`test/audit.test.ts`). The CLI has to build the sources and call them.

- Checks (`src/audit.ts`, plain code, no model, no network): the audit hash chain verifies; every external write has one receipt that matches its tool and arguments and was consumed once, and no receipt was consumed without a write; every budget envelope keeps its invariants (spent within allocated, whole minor units, same currency, net moves within the 20% monthly limit, using `MONTHLY_NET_LIMIT_BPS` from `@hades/org`); the ledger balances in every currency. A source that throws or returns nonsense makes its check `error`, which fails the audit.
- The sources are ports (`AuditSources`) so the code in `src` imports no vault, org or finance code. Second pass: `test/qa-audit.test.ts` runs the four checks against the real `AuditLog` chain of `@hades/vault` (an honest chain passes, an exported chain with one entry changed fails at that entry) and the real ledger of `@hades/finance` (its trial balance balances in every currency), with exit codes 0 and 1. Still hand-built: the gateway's receipts and org's budget envelopes, which `src/audit.ts` cannot reach without importing them and which the CLI has to wire.
- No way to change a check from the packs: the list of checks is frozen, the function takes no selection or options, and a test fails if any role or skill in any pack holds an `audit.*` tool other than `audit.run`, `audit.ledger`, `audit.eval-rerun` and `audit.report`, or one whose name says edit, configure, skip or waive. The runtime's built-in tool catalog was not audited for such a tool.
- Auditor, eval re-runner and ledger auditor are three skills of the one `auditor` role, because the QA roster in `@hades/org` has a single audit role. The department can veto; `engine.test.ts` shows the pack's SOPs stop under a veto until the user overrides.
- The checks run in whatever process calls them. Running them inside `vaultd`, out of reach of the `hades` process, needs the CLI and vaultd wiring. The tools `audit.*` are names inside the ceiling that nothing implements yet.

## Progress

- 2026-11-30 partial: Deterministic checks and exit code done and tested; the hades audit command is in the CLI
- 2026-12-01 partial: Audit checks run against the real chain and ledger; hades audit is CLI work
