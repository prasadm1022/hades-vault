---
id: HV-110
title: Adversarial internal security review
phase: P6
epic: hardening
area: knowledge/security
status: partial
priority: p0
depends_on:
  - HV-026
  - HV-024
  - HV-023
  - HV-041
gate: P6
---

## Goal

A reviewer who did not write the code attacks the trust kernel and records findings with fixes.

## Acceptance criteria

- [x] Findings in `knowledge/security/review-internal.md` with severity and status
- [ ] Every high finding fixed with a regression test
- [x] States plainly that this is not a substitute for the external review

## Notes

- Interim review fixed; vault, runtime races, skills, cli/adapters, org/learning not yet reviewed.
- F1 to F8 are fixed with regression tests (see the findings table for commits), but the criterion "every high finding fixed" stays open until the review covers the areas above: more findings may follow.

## Progress

- 2026-12-03 partial: interim review fixed; vault, runtime races, skills, cli/adapters, org/learning not yet reviewed
