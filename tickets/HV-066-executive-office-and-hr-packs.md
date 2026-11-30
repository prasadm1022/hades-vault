---
id: HV-066
title: Executive Office and HR packs
phase: P2
epic: packs
area: packages/packs
status: done
priority: p1
depends_on:
  - HV-048
  - HV-040
reuse:
  - mode: new
---

## Goal

Chief of staff, intake analyst, portfolio office, product manager; HR Talent, Learning and Evaluation, Performance.

## Acceptance criteria

- [x] Role templates validate against the schema
- [x] Executive skills cannot approve on the user's behalf

## Notes

Written fresh; headcount (listed earlier as an adapt source) was not read, so the reuse mode is `new`.

- Executive pack: `project-manager` (generic), `chief-of-staff`, `intake-analyst`; SOPs `goal-intake`, `portfolio-planning`, `decision-support`; five skills. HR pack: `hr-talent`, `learning-reviewer`; SOPs `staffing-request`, `performance-review-cycle`; three skills.
- Role templates are parsed with `RoleTemplate` and checked against the department ceiling by the loader (`test/loader.test.ts`, `test/packs.test.ts`). Every shipped skill says it cannot approve, confirm or sign off for the CEO and holds no reserved class and no tool whose name decides for the user (`packs.test.ts`, "executive office guardrails"). The charter SOP hands a draft to the CEO and says it cannot confirm. Each SOP also runs brief to retro through the real `SopEngine` on a scripted executor (`engine.test.ts`).
- Portfolio office, product manager and the HR Performance team are skills of roster roles, not roles: `@hades/org` rosters have no such roles and HR cannot hire a role that is not in the roster.
- Tools such as `org.proposal.write`, `org.review.read` and `org.charter.read` are named inside the department ceilings but nothing implements them yet; a missing tool is unavailable to the run, never a wider grant.
- The built-in templates asked for `docs.*` for the learning reviewer, which the HR ceiling does not allow, so HR silently cut it at hire. The pack's template stays inside the ceiling.

## Progress

- 2026-11-30 done: Executive and HR packs: 5 roles, 5 SOPs, 8 skills
