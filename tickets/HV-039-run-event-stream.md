---
id: HV-039
title: Run event stream
phase: P1
epic: runtime
area: packages/runtime
status: in-progress
priority: p0
depends_on:
  - HV-031
gate: P1
---

## Goal

Emit typed events (model call, tool call, approval, taint, usage) so the learning plane can build traces without touching the loop.

## Acceptance criteria

- [ ] Event types are exported and documented
- [ ] Every run emits start and end events
- [ ] Events contain no raw secrets

## Progress

- 2026-11-29 in-progress
