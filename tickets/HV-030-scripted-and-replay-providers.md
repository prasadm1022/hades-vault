---
id: HV-030
title: Scripted and replay providers
phase: P1
epic: runtime
area: packages/runtime
status: done
priority: p0
depends_on:
  - HV-027
gate: P1
---

## Goal

Deterministic providers for tests and the offline demo: scripted turns and recorded replay.

## Acceptance criteria

- [x] Scripts can express text, tool calls and errors
- [x] Replay fails loudly on any unexpected request

## Notes

- Tests: test/scripted-replay.test.ts (text, tool calls, errors, holds, expectations; replay misses and reuse fail loudly).

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/runtime/test; see Notes
