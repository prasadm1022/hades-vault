---
id: HV-074
title: Eval board and held-out sets
phase: P3
epic: learning
area: packages/learning
status: done
priority: p1
depends_on:
  - HV-073
---

## Goal

Per task type held-out cases, scores over time and nightly regression.

## Acceptance criteria

- [x] At least 30 labelled cases tracked per task type before graduation counts
- [x] Regression alarm on a drop larger than 5 points

## Progress

- 2026-11-30 in-progress

## Notes

- Code: `packages/learning/src/evalboard.ts`; tests: `test/evalboard.test.ts` (12).
- Cases are labelled inputs with deterministic checks (the skills package's `EvalCheck`). `countsForGraduation(taskType)` is true from 30 cases; graduation (HV-076) refuses a held-out score taken with fewer. The regression alarm compares a score with the previous one for the same subject and task type in integers, so exactly 5 points is no alarm and 5.17 points is. `nightly()` re-scores a list of targets and keeps going when one fails; the schedule itself (cron) belongs to the CLI.
- A run that fed a candidate cannot become a held-out case (and the distiller skips held-out runs). A `teacher-verified` case needs the producing executor and the terms gate must allow it.
- Not done: scores are not weighted by case difficulty, and adding cases between two scores can look like a regression (the alarm does not compare case sets).
- 2026-11-30 done: eval board, held-out cases, regression alarm, 12 tests
