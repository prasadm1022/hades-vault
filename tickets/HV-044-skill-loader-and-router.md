---
id: HV-044
title: Skill loader and router
phase: P1
epic: skills
area: packages/skills
status: done
priority: p1
depends_on:
  - HV-043
reuse:
  - mode: reference
    source: ai-engineering-from-scratch
---

## Goal

Load skills for an employee and task with progressive disclosure, and derive the grant layer from each skill's `requires`.

## Acceptance criteria

- [x] Descriptions load first, bodies on demand
- [x] Quarantined skills yield an empty grant layer
- [x] Routing picks skills by task type and description match

## Notes

- `packages/skills/test/library.test.ts`: names and descriptions load without opening any body, bodies load on demand with a hash re-check, quarantined skills empty the whole grant layer and are flagged untrusted, routing is by task type then description match and is deterministic across input orders. Also exercised against a real registry.
- Enforcement of the empty layer and of `untrusted` happens in vaultd and the runtime, not here.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: progressive-disclosure library, deterministic router, quarantine empties grant layer
