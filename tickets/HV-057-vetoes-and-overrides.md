---
id: HV-057
title: Vetoes and overrides
phase: P2
epic: org
area: packages/org
status: done
priority: p1
depends_on:
  - HV-053
---

## Goal

Security, Legal and QA & Audit can block a ticket from advancing; only the user can override, with a card.

## Acceptance criteria

- [x] A vetoed ticket cannot reach `deliver` (test)
- [x] The override card states who vetoed and why

## Notes

- Tests: test/veto.test.ts (only the three veto holders, withdraw only by the vetoing department, override card facts from stored data naming who vetoed and why, approve/deny/lapse, non-human, stale, forged and wrong-purpose cards) and test/sop-resilience.test.ts (a vetoed ticket never reaches deliver, including a veto that lands mid-review or at deliver).

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/org/test; see Notes
