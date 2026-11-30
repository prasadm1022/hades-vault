---
id: HV-049
title: Goal intake and charters
phase: P2
epic: org
area: packages/org
status: done
priority: p0
depends_on:
  - HV-047
  - HV-048
gate: P2
---

## Goal

Goals arrive from the console, a coding agent or an API. Anything from a coding agent is a draft. A charter is proposed and only the user confirms it, through an approval card.

## Acceptance criteria

- [x] Coding-agent goals cannot become active without console confirmation (test)
- [x] Charter drafting works with a model and with a deterministic template when no model is available
- [x] Confirmation creates a `charter` approval card with the facts restated from stored data

## Notes

- Tests: test/intake.test.ts (coding-agent goals stay drafts and tainted; activation needs an applied console card; presence check; non-human decisions, forged and stale cards refused; card facts restated from stored data and unaffected by goal text; template fallback with no model, prose, a bad shape or a failing model).
- Charter drafting with a real model is untested; the tests use a scripted ModelPort.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: criteria ticked, each backed by tests in packages/org/test; see Notes
