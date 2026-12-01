# QA and Internal Audit pack

An auditor who runs the vault's fixed checks, re-runs evaluation suites and audits the ledger. The
department can veto a release that fails its checks, and only the CEO can override.

| Part   | What                                                                                                     |
| ------ | -------------------------------------------------------------------------------------------------------- |
| Roles  | `auditor` (the roster's `tester` is generic and comes from the software-development pack)                |
| SOPs   | `internal-audit` (department default, `.internal-audit`, `.quality-check`), `eval-rerun`, `ledger-audit` |
| Skills | `audit-run`, `eval-rerun`, `ledger-audit`                                                                |
| Code   | `runAuditChecks`, `auditExitCode`, `formatAuditReport` in `src/audit.ts`                                 |

## Deterministic checks the core cannot change

`runAuditChecks(sources, now)` always runs four checks, in order, and takes no selection and no options:

1. the audit hash chain verifies end to end;
2. every external write has one matching, single-use receipt, and no receipt was consumed without a write;
3. every budget envelope keeps its invariants (spent within allocated, net moves within the 20% monthly limit, whole numbers of minor units);
4. the ledger balances: debits equal credits in every currency.

A check whose source throws, or returns nonsense, is `error`, which fails the audit like `fail` does.
`auditExitCode` is 0 only when all four ran and passed. The list of checks is a frozen constant and
the function has no parameter to skip or add one. The sources are ports (`AuditSources`) that the CLI
wires to the vault's `AuditLog.verifyChain`, the gateway's receipts, the org's budget envelopes and the
finance ledger's trial balance; this package imports none of them.

No role holds a tool that edits, skips, configures or waives a check: the auditor's audit tools are
exactly `audit.run`, `audit.ledger`, `audit.eval-rerun` and `audit.report` (never the wildcard), and a
test fails if a role in any pack gets another `audit.*` tool.

## Run against the real sources

`test/qa-audit.test.ts` runs the four checks with the real audit chain of `@hades/vault`
(`AuditLog.verifyChain`, and `verifyAuditJsonl` on an exported chain with one entry changed) and the
real ledger of `@hades/finance` (its trial balance), and checks the exit codes. The receipts and the
budget envelopes are still hand-built there: the gateway's receipts and org's envelopes are for the CLI to wire.

## What is not here

- The `hades audit` command itself lives in `@hades/cli`. It has to build the sources and call `runAuditChecks`, print `formatAuditReport` and exit with `auditExitCode`.
- Running the checks inside `vaultd`, out of reach of the `hades` process, needs the CLI and vaultd wiring. As a plain function they run in whichever process calls them.
- `audit.run`, `audit.ledger`, `audit.eval-rerun` and `audit.report` are names inside the department ceiling that the runtime or CLI still has to register.
