---
id: HV-008
title: Ticket system and tooling
phase: P0
epic: foundations
area: scripts
status: done
priority: p0
depends_on:
  - HV-001
---

## Goal

Tickets as markdown with validated front matter, a generated index, a `next` command and a `status` command.

## Acceptance criteria

- [x] `npm run check:tickets` validates ids, dependencies, cycles and that `done` means every criterion is ticked
- [x] `tickets/INDEX.md` is generated and checked for staleness

## Progress

- 2026-11-29 done: built in the initial scaffold
