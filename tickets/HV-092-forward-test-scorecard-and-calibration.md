---
id: HV-092
title: Forward-test scorecard and calibration
phase: P4
epic: trading
area: packages/trading
status: done
priority: p1
depends_on:
  - HV-091
gate: P4
reuse:
  - mode: new
    source: scorecard
---

## Goal

Hit rate, expected value, Brier score, calibration curve, drawdown and cost-adjusted return from paper results.

## Acceptance criteria

- [x] Metrics tested against hand-computed examples
- [x] Daily scorecard output is deterministic

## Notes

- Written from scratch; nothing was adapted from calibrain-harness, and the `reuse` entry was changed to match.
- Every metric is tested against figures worked out by hand in `test/scorecard.test.ts` (hit rate, expected value, profit factor, drawdown, daily Sharpe, Brier score, skill score, calibration bins, cost-adjusted return). Output is bigint fixed point, JSON with sorted keys and Markdown with no timestamps; a reviewed golden file pins the Markdown.
- Calibration needs outcomes resolved by the caller; nothing links a signal to the trade it opened.

## Progress

- 2026-11-30 done: scorecard with hand-computed tests, deterministic Markdown and JSON
