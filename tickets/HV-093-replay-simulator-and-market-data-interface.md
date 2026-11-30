---
id: HV-093
title: Replay simulator and market data interface
phase: P4
epic: trading
area: packages/trading
status: done
priority: p1
depends_on:
  - HV-091
reuse:
  - mode: reference
    source: hikyuu
---

## Goal

Replay historical bars through a strategy with point-in-time data (no look-ahead); a market-data interface with a CSV provider.

## Acceptance criteria

- [x] Look-ahead is impossible by construction (test)
- [x] Strategy interface accepts any signal source, including a model sidecar

## Notes

A licensed point-in-time feed is a separate blocked ticket.

- Look-ahead guard: the strategy gets a `PointInTimeData` fixed at the replay time; later requests throw `LookAheadError` and are also recorded by the replayer, so swallowing the error still fails the run. `test/replay.test.ts` runs cheating strategies, and disabling the guard makes them fail (checked by hand).
- Limit: strategies run in-process. One that was handed the raw data some other way (a closure, an import) can read the future and nothing here can see it. Model sidecars should run out of process and receive only context-derived data.
- The CSV provider refuses duplicates, bad rows, bars out of order and bars off the interval grid, and reports gaps; the replay refuses gaps unless `allowDataGaps`.
- Data from a vendor feed with restated history is a data problem this package cannot see.

## Progress

- 2026-11-30 done: point-in-time replay, CSV provider with gap and duplicate detection, cheating-strategy tests
