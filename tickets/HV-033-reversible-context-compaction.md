---
id: HV-033
title: Reversible context compaction
phase: P1
epic: runtime
area: packages/runtime
status: in-progress
priority: p1
depends_on:
  - HV-031
reuse:
  - mode: adapt
    source: billion-context
---

## Goal

Compress old turns into retrievable archives so long runs stay inside the context window without losing information.

## Acceptance criteria

- [ ] Archived segments round-trip losslessly
- [ ] A search tool retrieves archived content
- [ ] Token budget respected

## Progress

- 2026-11-29 in-progress
