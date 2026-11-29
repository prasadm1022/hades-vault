---
id: HV-071
title: Run reviewer and lessons
phase: P3
epic: learning
area: packages/learning
status: todo
priority: p0
depends_on:
  - HV-070
gate: P3
reuse:
  - mode: adapt
    source: TokenEconomizer
---

## Goal

HR's Learning and Evaluation team reviews outcomes, finds root causes and writes 0 to 3 lessons per run. Trading lessons unlock after the trade settles.

## Acceptance criteria

- [ ] Never more than 3 lessons per run
- [ ] Lessons from tainted traces are held, not accepted
- [ ] Trading lessons carry `unlocksAt`
