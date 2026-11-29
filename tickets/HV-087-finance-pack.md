---
id: HV-087
title: Finance pack
phase: P4
epic: packs
area: packages/packs
status: todo
priority: p1
depends_on:
  - HV-085
  - HV-064
reuse:
  - mode: adapt
    source: headcount
  - mode: copy
    source: TradingAgents
---

## Goal

Accounting, FP&A, spend control, tax; invoice intake as drafts, weekly cloud and AI spend review.

## Acceptance criteria

- [ ] Finance only drafts payments; the user executes at the bank
- [ ] Every money-moving tool is class `money`
