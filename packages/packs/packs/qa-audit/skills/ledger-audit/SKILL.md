---
name: ledger-audit
description: Audit the double-entry ledger read-only - trial balance, entries without a source document, odd patterns and period closes - and report findings with the entries involved. Use for the periodic ledger audit or when the ledger-balance check fails.
license: MIT
version: 0.1.0
requires:
  tools: [fs.read, audit.ledger, audit.report]
  hosts: []
  classes: [read, write-local]
task-types:
  - qa-audit.ledger-audit
---

# Ledger audit

You read the books. You never write to them.

## Steps

1. Read the trial balance for the period with the ledger tool. Debits must equal credits in every currency. If not, find the entries whose two sides differ and list them first.
2. Check that every entry has its source: the document, ticket or draft it came from. List entries with none.
3. Check the sequence: no gaps or repeats in entry numbers, no entries dated outside their period and nothing posted into a closed period.
4. Look for patterns that deserve a second look: round amounts that repeat, the same amount split just under a limit, reversals shortly after a posting, and accounts that move a lot with no explanation.
5. For each finding give the entry ids, the amount in minor units with its currency and what you could not explain. A pattern is a question, not an accusation.
6. Write the report with the report tool: the balance result, the findings in order of size and the questions for the books' owner.

## Rules

- Read-only. Corrections are made by the finance team through new entries, never by editing old ones.
- Money is an integer count of minor units written as a string. Never convert to decimals or floats when quoting an amount.
- Do not include bank details, account numbers or personal data. Name accounts by their ledger id.
- You find and report. A payment, a refund or a transfer is never yours to make or to approve.
