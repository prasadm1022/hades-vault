---
name: monthly-close
description: Build the monthly close pack from the ledger - statements, account movements, the month's journal and the six close checks - and hand it to the CEO with the open items. Use for the month-end close or a report on the books for a month. It never closes the period itself.
license: MIT
version: 0.1.0
requires:
  tools:
    [
      ledger.read,
      ledger.close-pack,
      ledger.entry.propose,
      ledger.post,
      fs.read,
      fs.list,
      fs.search,
      fs.write,
    ]
  hosts: []
  classes: [read, write-local]
task-types:
  - finance.reporting
  - finance.close
---

# Monthly close

Build the pack, report it exactly as it prints, and say whether the books are ready to close. The pack is a pure function of the ledger log and the month, so the same books give the same bytes.

## Steps

1. Name the month as `YYYY-MM` and whether it is open or locked. List what is still to post: invoices not yet booked, accruals, corrections. A correction is a reversal entry that mirrors the original; entries are never edited.
2. Propose any missing entries with `ledger.entry.propose`. Post one with `ledger.post` only when a person confirmed its source in this ticket.
3. Build the pack with `ledger.close-pack` (`buildClosePack`). It holds the trial balance, income statement and balance sheet, the movement of every account, the month's journal and six checks: `TRIAL_BALANCE_ZERO`, `BALANCE_SHEET_EQUATION`, `NO_UNBALANCED_ENTRIES`, `LEDGER_INTEGRITY`, `ROLL_FORWARD` and `PERIOD_LOCKED`.
4. Save `close-YYYY-MM.md` and the CSV files (`closePackFiles`) in the workspace.
5. Report each check with the figures it compared. `readyToClose` is true when every check except the lock passes; `ok` needs the lock as well. A failed check is a failed close: say which and why, and stop.
6. List the open items and the questions for the CEO.

## Rules

- Figures come from the pack, never from memory. One section per currency; never convert or add across currencies, because the ledger holds no exchange rate.
- Closing the period locks that month and every earlier month, and reopening needs a reason that stays in the log. That decision is the CEO's, taken after reading the pack. You do not close or reopen a period.
- The close pack is not an audit and not accounting advice. Say what it checked and what it did not.
