---
id: HV-050
title: Ticket decomposition
phase: P2
epic: org
area: packages/org
status: done
priority: p0
depends_on:
  - HV-049
gate: P2
---

## Goal

Break a confirmed charter into tickets with dependencies, acceptance criteria and task types.

## Acceptance criteria

- [x] Dependency graph is acyclic by construction
- [x] Each ticket has at least one acceptance criterion
- [x] Task types follow `<department>.<task>`

## Notes

- Tests: test/decompose.test.ts (acyclic by construction, cycle finder over stored tickets, acceptance criteria on every ticket, task types, cross-department contracts, only an active charter once).

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/org/test; see Notes
