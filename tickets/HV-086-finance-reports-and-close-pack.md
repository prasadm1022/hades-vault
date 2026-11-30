---
id: HV-086
title: Finance reports and close pack
phase: P4
epic: finance
area: packages/finance
status: done
priority: p1
depends_on:
  - HV-085
gate: P4
---

## Goal

Trial balance, income statement, balance sheet and a monthly close pack as Markdown and CSV.

## Acceptance criteria

- [x] Close pack balances for a worked example
- [x] Period lock prevents back-dated posting
- [x] Output is deterministic

## Progress

- 2026-11-30 in-progress: starting reports and close pack
- 2026-11-30 done: close pack, period lock and byte-identical output tested against hand-worked figures and goldens
