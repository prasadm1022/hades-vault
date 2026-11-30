---
id: HV-076
title: Graduation levels
phase: P3
epic: learning
area: packages/learning
status: done
priority: p0
depends_on:
  - HV-074
  - HV-034
gate: P3
---

## Goal

G0 to G3 per employee and task type with the plan's thresholds, automatic demotion and review sampling.

## Acceptance criteria

- [x] G1: 20 shadow runs, at least 80% plan agreement, at least 85% held-out pass rate
- [x] G2: 30 assisted runs, within 5 points of the teacher, 0 violations, at least 50% cheaper including review
- [x] G3: 60 days at G2 with no demotion; 1 in 20 audited, nightly regression
- [x] G2 reviews 1 in 5
- [x] Money, trading, credential and irreversible task types graduate preparation work only
- [x] Quality drop demotes automatically

## Progress

- 2026-11-30 in-progress

## Notes

- Code: `packages/learning/src/graduation.ts`; tests: `test/graduation.test.ts` (29).
- G1 uses the latest 20 shadow runs (mean plan agreement at least 80%) and the latest held-out score from the eval board (at least 85%, taken on at least 30 labelled cases, no older than 30 days). G2 uses the latest 30 reviewed assisted runs: pass rate within 5 points of the teacher's (integer cross-multiplication, so exactly 5 passes), no violation, and cost per run including review at most half the teacher's. G3 needs 60 days since the last level change, at least 6 reviewed G2 runs, no violation, no open regression alarm.
- Review sampling is exactly one run in every block of 5 (G2) or 20 (G3), at a position chosen by a keyed hash (`samplingKey`, from the vault in production) so an employee cannot tell which run is reviewed.
- Demotion is automatic: a violation, an open regression alarm, or a reviewed pass rate (last 20, at least 10) more than 10 points under the teacher's (70% when there is no teacher baseline). The demotion gap is deliberately twice the promotion gap so an employee who just qualified is not demoted by the next unlucky run (decision recorded in the README).
- Reserved task types (money, trading, credential, cloud, publish, irreversible; found from the task type's name and any declared classes, which can only add) report `preparationOnly`; `mayActWithoutCard` is false for every reserved class at every level, and the act is reviewed every time.
- Not done: the plan-agreement score and the pass/fail of each run are supplied by the caller (the SOP engine or the reviewer); nothing here computes them from a trace. The level is written to org through a `LevelPort` the CLI must wire to org's `levels` collection.
- 2026-11-30 done: graduation levels G0-G3, sampling, demotion, preparation-only, 29 tests
