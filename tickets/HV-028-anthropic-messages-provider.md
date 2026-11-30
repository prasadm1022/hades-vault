---
id: HV-028
title: Anthropic Messages provider
phase: P1
epic: runtime
area: packages/runtime
status: in-progress
priority: p1
depends_on:
  - HV-027
---

## Goal

Call the Anthropic Messages API through the egress port with the key held by handle.

## Acceptance criteria

- [ ] Request and response mapping tested with fixtures
- [ ] Retries with backoff on 429 and 5xx, none on 4xx
- [ ] Cache token usage mapped

## Progress

- 2026-11-29 in-progress
