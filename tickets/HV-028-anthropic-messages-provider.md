---
id: HV-028
title: Anthropic Messages provider
phase: P1
epic: runtime
area: packages/runtime
status: done
priority: p1
depends_on:
  - HV-027
---

## Goal

Call the Anthropic Messages API through the egress port with the key held by handle.

## Acceptance criteria

- [x] Request and response mapping tested with fixtures
- [x] Retries with backoff on 429 and 5xx, none on 4xx
- [x] Cache token usage mapped

## Notes

- Tests: test/providers.test.ts (golden request through the egress port with the key held by handle, retry table for 429/5xx versus 4xx, Retry-After, cache usage, error text without the request body).
- Fixtures are hand-written (see HV-027). The provider has not been run against the live API.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/runtime/test; see Notes
