---
id: HV-044
title: Skill loader and router
phase: P1
epic: skills
area: packages/skills
status: in-progress
priority: p1
depends_on:
  - HV-043
reuse:
  - mode: adapt
    source: ai-engineering-from-scratch
---

## Goal

Load skills for an employee and task with progressive disclosure, and derive the grant layer from each skill's `requires`.

## Acceptance criteria

- [ ] Descriptions load first, bodies on demand
- [ ] Quarantined skills yield an empty grant layer
- [ ] Routing picks skills by task type and description match

## Progress

- 2026-11-29 in-progress
