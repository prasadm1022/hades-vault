---
id: HV-090
title: Full HR pack
phase: P4
epic: packs
area: packages/packs
status: done
priority: p2
depends_on:
  - HV-066
  - HV-076
---

## Goal

Talent, Learning and Evaluation, and Performance teams; retirement on advice.

## Acceptance criteria

- [x] Retirement follows the 2-failed-reviews rule
- [x] HR cannot widen any employee's hands

## Notes

Delivered together with the HR pack of HV-066, then completed now that HV-076 (graduation levels) exists, so the Learning and Evaluation work uses graduation data.

- Retirement: the `performance-review` skill states the rule and advises keep, warn or retire from stored records; it has no tool that retires anyone. A test checks the number written in the skill equals `MAX_FAILED_REVIEWS` from `@hades/org`, which is the number org applies. The advice goes out as an org proposal; org applies the rule itself.
- Hands: no HR role or skill holds a tool that hires, retires, grants or widens (the loader refuses such names for every pack), the HR tools are reads plus `org.proposal.write`, and `SopDefinition` has no permission field.
- Teams: Talent is `hr-talent`; Learning and Evaluation and Performance are both `learning-reviewer`, because the HR roster has no separate performance role (see HV-066 notes).
- Graduation: new skill `graduation-review` and SOP `graduation-review-cycle` (`hr.graduation-review`); `learning-reviewer` gains the read tool `org.level.read`. The skill says who is ready, one criterion short or demoted, from the learning plane's report. `test/hr.test.ts` fails if any number in it differs from the constants exported by `@hades/learning` (20 shadow runs, 80% and 85%, 30 assisted runs within 5 points at half the cost, 60 days at G2, review one in 5 and one in 20, demotion at 10 points). HR never writes a level, reserved task types graduate preparation only (checked against `defaultTaskClasses`), and a level is never grounds for retirement; the 2 failed reviews rule is unchanged.
- Not done: the graduation report has to be saved where HR can read it and the `org.level.read` tool does not exist yet (CLI wiring); the loader cannot refuse a level write by name because the HR ceiling is `org.*`, so a test pins that no pack names a tool that promotes, demotes or sets a level; the learning plane's `LessonBook` is the lesson sink but proposals reach it only through CLI wiring. Scripted tests only.

## Progress

- 2026-11-30 partial: HR pack delivered with HV-066; waits on graduation levels (HV-076)
- 2026-12-01 done: Full HR pack: graduation review added on top of retirement advice
