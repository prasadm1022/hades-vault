---
id: HV-080
title: Teacher dependence report
phase: P3
epic: learning
area: packages/learning
status: done
priority: p2
depends_on:
  - HV-076
---

## Goal

A monthly report per task type: teacher share, cost, pass rate and graduation level.

## Acceptance criteria

- [x] Report generated as Markdown and JSON
- [x] Review spend is metered separately

## Progress

- 2026-11-30 in-progress

## Notes

- Code: `packages/learning/src/report.ts`; tests: `test/report.test.ts` (5).
- `generateReport(store, clock, "YYYY-MM")` returns the report object, Markdown and canonical JSON. Per task type: runs by tier, teacher share of runs and of execution cost, execution cost by tier, pass rate by tier and employees per graduation level. Review, judge and audit spend come from the spend ledger and are reported in their own table, never folded into execution cost. Money is integer USD micro-dollars as decimal strings (`Money`, scale 6); rates are integer basis points; a test walks the JSON and fails on any non-integer number.
- Not done: pass rate is the run outcome (`success` share of traces), not the reviewed pass rate used for graduation; the monthly schedule and the file output belong to the CLI.
- 2026-11-30 done: teacher dependence report, Markdown and JSON, 5 tests
