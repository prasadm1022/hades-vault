---
id: HV-045
title: Skill evaluation harness
phase: P1
epic: skills
area: packages/skills
status: done
priority: p1
depends_on:
  - HV-044
reuse:
  - mode: reference
    source: skills
---

## Goal

Run a skill against held-out cases with any provider and grade the outputs with deterministic checks.

## Acceptance criteria

- [x] Cases and checks are data
- [x] Result reports pass rate, cost and failures
- [x] Works offline with the scripted provider

## Notes

- `packages/skills/test/eval.test.ts`: cases and checks are zod-validated data, the report has pass rate, integer USD micro cost, usage and every failed check, and a scripted completion function runs the whole suite offline.
- Gaps: one turn per case, tools are offered but never executed, and a `regex` check is length-capped but not cost-capped.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: eval harness with data checks and scripted completion
