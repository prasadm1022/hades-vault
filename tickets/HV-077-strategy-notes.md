---
id: HV-077
title: Strategy notes
phase: P3
epic: learning
area: packages/learning
status: done
priority: p1
depends_on:
  - HV-071
  - HV-041
---

## Goal

Versioned strategy notes per employee and task type with the same screening as skills and rollback.

## Acceptance criteria

- [x] Notes pass taint and scanner checks before use
- [x] Golden-set test before a new version goes live
- [x] Rollback restores the previous version

## Progress

- 2026-11-30 in-progress

## Notes

- Code: `packages/learning/src/strategy.ts`; tests: `test/strategy.test.ts` (10).
- A proposal is refused when it was written from a tainted run or from a lesson that is not accepted, when the skill scanner or the advice rules (no URLs or hosts, no widening hands, no skipping a gate, no secrets) catch it, when the task type has fewer than 5 golden cases, when it scores under 80% on the golden subset, or when it scores worse than the live version. Refused text that failed screening is not stored (it may hold what the scrubber removes).
- A live note is re-screened and checked against its hash every time `current()` is read, so an edit behind the store's back, or a screen that has since tightened, takes the note out of use. Rollback restores the previous live version; versions are numbered once and never reused.
- Not done: nothing writes the live version number to the org's `Employee.brain.strategyNotesVersion` (org keeps one number per employee, notes are per task type); the CLI wires `current()` into the prompt. Golden cases run on a scripted model in tests, so they show the gate works, not that a real model benefits from a note.
- 2026-11-30 done: strategy notes: screen, taint, golden gate, rollback, 10 tests
