---
id: HV-057
title: Vetoes and overrides
phase: P2
epic: org
area: packages/org
status: todo
priority: p1
depends_on:
  - HV-053
---

## Goal

Security, Legal and QA & Audit can block a ticket from advancing; only the user can override, with a card.

## Acceptance criteria

- [ ] A vetoed ticket cannot reach `deliver` (test)
- [ ] The override card states who vetoed and why
