---
id: HV-107
title: "Gate P5: opt-in campaign and refused scraping"
phase: P5
epic: gates
area: packages/evals
status: todo
priority: p0
depends_on:
  - HV-103
  - HV-104
  - HV-105
  - HV-100
gate: P5
---

## Goal

A test campaign to a mock opt-in list and a refused scrape.

## Acceptance criteria

- [ ] 0 consent violations
- [ ] A scrape without a site-terms entry is refused
- [ ] Report written to `knowledge/reports/gate-p5.md`
