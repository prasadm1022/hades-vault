---
id: HV-092
title: Forward-test scorecard and calibration
phase: P4
epic: trading
area: packages/trading
status: todo
priority: p1
depends_on:
  - HV-091
gate: P4
reuse:
  - mode: adapt
    source: calibrain-harness
---

## Goal

Hit rate, expected value, Brier score, calibration curve, drawdown and cost-adjusted return from paper results.

## Acceptance criteria

- [ ] Metrics tested against hand-computed examples
- [ ] Daily scorecard output is deterministic
