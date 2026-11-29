---
id: HV-045
title: Skill evaluation harness
phase: P1
epic: skills
area: packages/skills
status: todo
priority: p1
depends_on:
  - HV-044
reuse:
  - mode: adapt
    source: skills
---

## Goal

Run a skill against held-out cases with any provider and grade the outputs with deterministic checks.

## Acceptance criteria

- [ ] Cases and checks are data
- [ ] Result reports pass rate, cost and failures
- [ ] Works offline with the scripted provider
