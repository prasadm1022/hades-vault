---
id: HV-059
title: Coding-agent teacher adapters
phase: P2
epic: adapters
area: packages/adapters
status: in-progress
priority: p1
depends_on:
  - HV-031
  - HV-005
reuse:
  - mode: adapt
    source: claudian
---

## Goal

Run Claude Code, Codex or Qoder headlessly as the teacher: locate the CLI, manage the process, capture output, enforce timeouts.

## Acceptance criteria

- [ ] Tested against fake CLI fixtures; no network in tests
- [ ] A teacher run is never recorded for learning unless the terms gate allows it
- [ ] Process cleanup on abort

## Progress

- 2026-11-30 in-progress
