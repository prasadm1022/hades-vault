---
id: HV-033
title: Reversible context compaction
phase: P1
epic: runtime
area: packages/runtime
status: done
priority: p1
depends_on:
  - HV-031
reuse:
  - mode: reference
    source: billion-context
---

## Goal

Compress old turns into retrievable archives so long runs stay inside the context window without losing information.

## Acceptance criteria

- [x] Archived segments round-trip losslessly
- [x] A search tool retrieves archived content
- [x] Token budget respected

## Notes

- Tests: test/compaction.test.ts (lossless round trip including a property test over random conversations and budgets, token budget, search tool) and test/agent.test.ts (compaction inside a run retrieved through search_archive).
- Token counts are a 4-characters-per-token estimate and search is keyword based, not embedding based.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/runtime/test; see Notes
