---
id: HV-058
title: Sign-off flow
phase: P2
epic: org
area: packages/org
status: done
priority: p0
depends_on:
  - HV-053
  - HV-020
gate: P2
---

## Goal

A charter completes only when the user signs off a card summarising the evidence; retro lessons are queued for the learning plane.

## Acceptance criteria

- [x] No path to `signed-off` bypasses the card
- [x] Card summary is built from stored evidence, not agent text

## Notes

- Tests: test/signoff.test.ts (readiness problems, card facts and summary from stored evidence and run history, agent free text absent, hostile refs quoted on one line, approve/deny/lapse, non-human, stale evidence, forged and wrong-purpose cards, one charter's card cannot sign off another, verify() catches a status written by hand, and a source scan showing signoff.ts is the only code that writes a signed-off charter) and test/sop-resilience.test.ts (retro lessons queued).

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/org/test; see Notes
