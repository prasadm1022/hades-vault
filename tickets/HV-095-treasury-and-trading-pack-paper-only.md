---
id: HV-095
title: Treasury and Trading pack (paper only)
phase: P4
epic: packs
area: packages/packs
status: todo
priority: p1
depends_on:
  - HV-091
  - HV-092
reuse:
  - mode: adapt
    source: TradingAgents
  - mode: integrate
    source: Kronos
---

## Goal

Research desk, paper execution desk with a risk officer, quant cell; treasury cash view.

## Acceptance criteria

- [ ] Every order tool is class `trading` and is paper-only
- [ ] No tool can hold withdraw-capable keys
- [ ] Analyst, debate and risk-desk flow runs on scripted providers
