---
id: HV-039
title: Run event stream
phase: P1
epic: runtime
area: packages/runtime
status: done
priority: p0
depends_on:
  - HV-031
gate: P1
---

## Goal

Emit typed events (model call, tool call, approval, taint, usage) so the learning plane can build traces without touching the loop.

## Acceptance criteria

- [x] Event types are exported and documented
- [x] Every run emits start and end events
- [x] Events contain no raw secrets

## Notes

- Tests: test/events.test.ts (start and end on every outcome, ordering and call-to-result pairing, planted secrets scrubbed from every field, throwing sinks, the README lists every event type).

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/runtime/test; see Notes
