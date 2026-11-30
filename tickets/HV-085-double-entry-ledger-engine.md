---
id: HV-085
title: Double-entry ledger engine
phase: P4
epic: finance
area: packages/finance
status: done
priority: p0
depends_on:
  - HV-003
gate: P4
reuse:
  - mode: reference
    source: sure
  - mode: new
    source: ledger
---

## Goal

A permissive double-entry ledger: accounts, journal entries, trial balance, period close, multi-currency with explicit FX entries, immutable entries with reversals.

## Acceptance criteria

- [x] Property tests: every posted entry balances, trial balance sums to zero
- [x] Entries are immutable; corrections are reversals
- [x] All arithmetic uses bigint minor units
- [x] Clean-room: written from accounting principles, not from AGPL source

## Progress

- 2026-11-30 in-progress: starting ledger engine
- 2026-11-30 done: 224+ tests incl. property tests; README records the clean-room attestation
