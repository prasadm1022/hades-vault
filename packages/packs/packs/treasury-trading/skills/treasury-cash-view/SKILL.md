---
name: treasury-cash-view
description: Build a cash view from the finance reports saved in the workspace - positions by currency, upcoming obligations, runway and concentration - with the paper portfolio shown apart and labelled paper. Use when a ticket asks about cash position, runway, exposure or treasury. Read-only; it holds no account access and moves no cash.
license: MIT
version: 0.1.0
requires:
  tools: [paper.portfolio, fs.read, fs.list, fs.search, fs.write]
  hosts: []
  classes: [read, write-local]
task-types:
  - treasury-trading.treasury-report
---

# Treasury cash view

Show where the cash is, what is due and how long it lasts. The Treasury hands have no ledger tool, so the figures come from the close pack and the reports that Finance saved in the workspace. Say which files and which as-of date.

## Steps

1. Read the latest close pack and balance sheet. List cash and bank positions per currency with the as-of date. Never convert or add currencies together.
2. List upcoming obligations from the payment drafts and the payables report, by due date. A payment draft is an obligation, not a payment, until the ledger shows it settled.
3. Compute runway as cash divided by the average monthly net outflow over the period you name. State the period and show the arithmetic.
4. Show concentration: the share of cash by account and by currency, and any account over half the total.
5. Add the paper portfolio from `paper.portfolio` in its own section headed PAPER, never netted against cash and never counted in the runway.
6. Flag stale as-of dates, obligations larger than cash inside the horizon and any figure you could not source. Save the view to `treasury/cash-<date>.md`; every figure cites its file.

## Rules

- You hold no bank access and move no cash. A payment is drafted by Finance and carried out by the CEO.
- Paper profit is not money. Say so wherever paper figures appear.
