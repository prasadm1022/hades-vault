---
id: HV-038
title: Failure-loop guard and tool pruning
phase: P1
epic: runtime
area: packages/runtime
status: in-progress
priority: p2
depends_on:
  - HV-031
reuse:
  - mode: adapt
    source: TokenEconomizer
---

## Goal

Detect repeated identical failures and stop or escalate; drop unused tool specs from the context.

## Acceptance criteria

- [ ] Three identical failures trigger escalation
- [ ] Pruning never removes a tool the skill requires

## Progress

- 2026-11-29 in-progress
