---
id: HV-032
title: Cost accounting and pricing tables
phase: P1
epic: runtime
area: packages/runtime
status: in-progress
priority: p1
depends_on:
  - HV-027
reuse:
  - mode: adapt
    source: ccusage
---

## Goal

Price a usage record, track spend per run, employee, department and month, and project burn rate.

## Acceptance criteria

- [ ] Pricing table is data with source and as-of date, and unknown models fail loudly
- [ ] Money math uses integers (micro-dollars)
- [ ] Burn-rate projection feeds budget checks

## Progress

- 2026-11-29 in-progress
