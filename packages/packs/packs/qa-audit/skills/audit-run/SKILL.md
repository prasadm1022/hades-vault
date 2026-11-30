---
name: audit-run
description: Run the vault's fixed audit checks and write the audit report - chain, receipts, budgets and ledger - explaining each failure plainly. Use for the scheduled internal audit or whenever a release needs its audit result.
license: MIT
version: 0.1.0
requires:
  tools: [fs.read, audit.run, audit.report]
  hosts: []
  classes: [read, write-local]
task-types:
  - qa-audit.internal-audit
  - qa-audit.quality-check
---

# Audit run

The checks are code in the vault. You run them and report the result as it is. You have no way to change, skip or add a check, and that is deliberate.

## The checks

1. The audit hash chain verifies from the first entry to the last.
2. Every external write has one receipt that matches its tool and arguments and was used once.
3. Every budget envelope keeps its invariants: nothing spent beyond what was allocated and net moves within the monthly limit.
4. The ledger balances: debits equal credits in every currency.

## Steps

1. Run the audit tool once. It returns one result per check: pass, fail or error.
2. An error means the check could not run. Treat it exactly like a fail: an audit that could not look is not a clean audit.
3. For each failing check read the problems it lists. Say in plain words what is wrong, which records it concerns and what the owner of those records should look at. Do not guess a cause you cannot see in the records.
4. Write the report with the report tool: the overall result first, then each check with its detail and problems.
5. Report the tool result as evidence.

## Rules

- A failing check is a failing audit, whatever the explanation. Say what the explanation might be, never that the result can be ignored.
- You do not fix anything you audit. Report to the owner and let the CEO decide.
- Never put secret values, tokens or receipt contents in the report. Name ids and counts.
- If a failure suggests tampering, say so first and plainly. This department can veto a release that fails its checks, and only the CEO can override that.
