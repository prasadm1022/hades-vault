---
id: HV-093
title: Replay simulator and market data interface
phase: P4
epic: trading
area: packages/trading
status: todo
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

- [ ] Look-ahead is impossible by construction (test)
- [ ] Strategy interface accepts any signal source, including a model sidecar

## Notes

A licensed point-in-time feed is a separate blocked ticket.
