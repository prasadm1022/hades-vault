---
id: HV-091
title: Paper trading engine
phase: P4
epic: trading
area: packages/trading
status: in-progress
priority: p0
depends_on:
  - HV-003
gate: P4
reuse:
  - mode: copy
    source: day-trader-skill
  - mode: adapt
    source: day-trader-skill
---

## Goal

Simulated orders, fills with fees and slippage, positions, P&L, and a risk gate (position sizing, exposure, daily loss limit).

## Acceptance criteria

- [ ] Deterministic with a seeded clock
- [ ] Risk gate rejects orders over limits
- [ ] No code path talks to a broker
- [ ] Position sizing logic carries MIT notices

## Progress

- 2026-11-30 in-progress
