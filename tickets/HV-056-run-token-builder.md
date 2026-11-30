---
id: HV-056
title: Run token builder
phase: P2
epic: org
area: packages/org
status: done
priority: p0
depends_on:
  - HV-052
  - HV-019
gate: P2
---

## Goal

For each run, build grant layers (employee hands, skill request, team, ticket, department ceiling) and request a token from `TokenIssuerPort`.

## Acceptance criteria

- [x] A skill can never add a permission its employee lacks
- [x] Learning never widens hands (test)
- [x] Taint from the goal source is passed through

## Notes

- Tests: test/tokens.test.ts (layer order, employee and team narrowed against the ceiling, a skill cut to what the employee holds, a property test that the effective grant is never wider than any layer, the employee's hands or the ceiling, reserved classes stripped from every layer when tainted, taint passed through as a copy, who may run, ttl clamps including a non-finite ttl, graduation level and brain changes leave layers identical) and test/sop-resilience.test.ts (taint through a whole run).
- vaultd does the authoritative intersection when it mints the token; org sends layers that are already narrow.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/org/test; see Notes
