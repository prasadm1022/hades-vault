---
id: HV-029
title: OpenAI-compatible provider
phase: P1
epic: runtime
area: packages/runtime
status: done
priority: p1
depends_on:
  - HV-027
---

## Goal

Chat completions against any OpenAI-compatible endpoint, for self-hosted specialist models.

## Acceptance criteria

- [x] Mapping tested with fixtures
- [x] Works against a local fake server in tests

## Notes

- Tests: test/providers.test.ts starts a real loopback HTTP server and reaches it through a loopback egress port, so the wire format is exercised end to end.
- Not tried against a real vLLM or llama.cpp server.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/runtime/test; see Notes
