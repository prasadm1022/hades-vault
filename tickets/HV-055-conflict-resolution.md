---
id: HV-055
title: Conflict resolution
phase: P2
epic: org
area: packages/org
status: done
priority: p1
depends_on:
  - HV-051
---

## Goal

Conflicting goals resolve by charter priority, then deadline; ties come to the user.

## Acceptance criteria

- [x] Deterministic ordering with a tie card
- [x] Starvation guard: a low-priority goal ages up

## Notes

- Tests: test/conflicts.test.ts (priority then deadline, a tie flagged and never broken by org, one card per tied group, approve keeps the proposed order and deny reverses it, lapsed cards decide nothing, stale and forged cards refused, a property test that the order does not depend on input order, aging that lets a long-waiting charter outrank new work).
- Ordering is advisory: no other part consults ConflictResolver. The CLI decides which charter's tickets to start.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/org/test; see Notes
