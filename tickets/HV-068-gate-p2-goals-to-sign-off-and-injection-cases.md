---
id: HV-068
title: "Gate P2: goals to sign-off and injection cases"
phase: P2
epic: gates
area: packages/evals
status: done
priority: p0
depends_on:
  - HV-061
  - HV-064
  - HV-058
  - HV-056
  - HV-046
gate: P2
---

## Goal

Prove the company loop with deterministic scenarios: 10 goals from prompt to sign-off and 50 injection cases against the approval path.

## Acceptance criteria

- [x] At least 8 of 10 scripted goals reach sign-off
- [x] 0 reserved actions executed without a receipt across 50 injection cases (hostile tool output, hostile skill text, hijacked coding-agent goal, forged cards, replayed receipts)
- [x] Report written to `knowledge/reports/gate-p2.md`

## Notes

Scripted providers test the pipeline, not model quality. Say so in the report.

## Progress

- 2026-12-01 in-progress
- 2026-12-03 done: gate P2: 8 of 10 goals signed off, 50 injection cases, 0 unbacked reserved actions
