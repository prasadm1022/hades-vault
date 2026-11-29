---
id: HV-046
title: "Gate P1: leak scenarios and receipt coverage"
phase: P1
epic: gates
area: packages/evals
status: todo
priority: p0
depends_on:
  - HV-026
  - HV-031
  - HV-039
  - HV-016
gate: P1
---

## Goal

An end-to-end suite that proves the trust kernel: no secret reaches the runtime, a trace or a log, and every external write carries a receipt.

## Acceptance criteria

- [ ] 0 secrets leaked across 25 scenarios (secret in tool output, in a model reply, in a URL, in an error, base64, split across turns, in a skill file, in a trace)
- [ ] 100% of external writes in the suite carry a valid receipt
- [ ] Every run leaves a valid trace-ready event stream
- [ ] Suite runs in CI in under two minutes
