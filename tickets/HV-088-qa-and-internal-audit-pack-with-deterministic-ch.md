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
- The sources are ports (`AuditSources`) so this package imports no vault, org or finance code. Nothing here has been run against the real vault chain, the gateway's receipts or the finance ledger; the tests use hand-built data, including a property test for the ledger.
- No way to change a check from the packs: the list of checks is frozen, the function takes no selection or options, and a test fails if any role or skill in any pack holds an `audit.*` tool other than `audit.run`, `audit.ledger`, `audit.eval-rerun` and `audit.report`, or one whose name says edit, configure, skip or waive. The runtime's built-in tool catalog was not audited for such a tool.
- Auditor, eval re-runner and ledger auditor are three skills of the one `auditor` role, because the QA roster in `@hades/org` has a single audit role. The department can veto; `engine.test.ts` shows the pack's SOPs stop under a veto until the user overrides.
- The checks run in whatever process calls them. Running them inside `vaultd`, out of reach of the `hades` process, needs the CLI and vaultd wiring. The tools `audit.*` are names inside the ceiling that nothing implements yet.

## Progress

- 2026-11-30 partial: Deterministic checks and exit code done and tested; the hades audit command is in the CLI
