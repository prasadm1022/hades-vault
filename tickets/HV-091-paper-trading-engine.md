---
id: HV-091
title: Paper trading engine
phase: P4
epic: trading
area: packages/trading
status: done
priority: p0
depends_on:
  - HV-003
gate: P4
reuse:
  - mode: new
    source: paper-trading-engine
---

## Goal

Simulated orders, fills with fees and slippage, positions, P&L, and a risk gate (position sizing, exposure, daily loss limit).

## Acceptance criteria

- [x] Deterministic with a seeded clock
- [x] Risk gate rejects orders over limits
- [x] No code path talks to a broker
- [x] Position sizing logic carries MIT notices

## Notes

- Plan said copy and adapt day-trader-skill (MIT). The engine and the sizing rule were written from scratch instead (fixed-fractional sizing is a standard rule), so no upstream notice exists to carry and there is no `ORIGIN.json`. `sizing.ts` carries the repository's MIT header and a provenance statement, checked by `test/sizing.test.ts`. The `reuse` entry was changed to match.
- Determinism, the paper-only literal, the no-network source scan and settlement are covered by `test/broker.test.ts`; the gate by `test/risk.test.ts` and `test/replay.test.ts`.
- Fixed while verifying: `reconcile` skipped a position that no fill explained; it now reports it.
- Not modelled (see the README): margin, borrow, corporate actions, exchange-calendar settlement. Gate suites run on scripted data and test the machinery, not strategy quality.

## Progress

- 2026-11-30 in-progress
- 2026-11-30 done: engine verified: determinism, paper-only, gate, settledAt and sizing provenance tested
