---
id: HV-056
title: Run token builder
phase: P2
epic: org
area: packages/org
status: in-progress
priority: p0
depends_on:
  - HV-052
  - HV-019
gate: P2
---

## Goal

For each run, build grant layers (employee hands, skill request, team, ticket, department ceiling) and request a token from `TokenIssuerPort`.

## Acceptance criteria

- [ ] A skill can never add a permission its employee lacks
- [ ] Learning never widens hands (test)
- [ ] Taint from the goal source is passed through

## Progress

- 2026-11-29 in-progress
