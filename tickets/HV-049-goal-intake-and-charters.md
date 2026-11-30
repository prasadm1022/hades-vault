---
id: HV-049
title: Goal intake and charters
phase: P2
epic: org
area: packages/org
status: in-progress
priority: p0
depends_on:
  - HV-047
  - HV-048
gate: P2
---

## Goal

Goals arrive from the console, a coding agent or an API. Anything from a coding agent is a draft. A charter is proposed and only the user confirms it, through an approval card.

## Acceptance criteria

- [ ] Coding-agent goals cannot become active without console confirmation (test)
- [ ] Charter drafting works with a model and with a deterministic template when no model is available
- [ ] Confirmation creates a `charter` approval card with the facts restated from stored data

## Progress

- 2026-11-29 in-progress
