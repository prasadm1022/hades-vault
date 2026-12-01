---
id: HV-071
title: Run reviewer and lessons
phase: P3
epic: learning
area: packages/learning
status: done
priority: p0
depends_on:
  - HV-070
gate: P3
reuse:
  - mode: reference
    source: TokenEconomizer
---

## Goal

HR's Learning and Evaluation team reviews outcomes, finds root causes and writes 0 to 3 lessons per run. Trading lessons unlock after the trade settles.

## Acceptance criteria

- [x] Never more than 3 lessons per run
- [x] Lessons from tainted traces are held, not accepted
- [x] Trading lessons carry `unlocksAt`

## Progress

- 2026-11-30 in-progress

## Notes

- Code: `packages/learning/src/reviewer.ts`, `lessons.ts`, `screen.ts`; tests: `test/reviewer.test.ts` (24, includes a fast-check property that no sequence of additions exceeds three lessons per run).
- Deterministic rules read failures, retries, denials, approval gates and guard trips; an optional `ModelPort` proposes more. Model output is validated, clipped, screened (scanner plus rules for URLs, hosts, widening hands, skipping a gate, secrets) and capped like everything else. A refused lesson is audited by rule id only and is not stored, so the cap holds for stored rows too.
- `LessonBook` also implements org's `LessonSink`, so retro lessons share the cap, the screen and the taint hold. Lessons have no grant field; a test pins that.
- Not done: clearing a held lesson is a console action that is not built here; the model reviewer has only been run against a scripted model, so lesson quality from a real model is unmeasured.
- 2026-11-30 done: reviewer, lesson book, screen, 24 tests
