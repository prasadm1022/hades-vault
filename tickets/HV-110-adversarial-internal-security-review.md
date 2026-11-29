---
id: HV-110
title: Adversarial internal security review
phase: P6
epic: hardening
area: knowledge/security
status: todo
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

- [ ] Findings in `knowledge/security/review-internal.md` with severity and status
- [ ] Every high finding fixed with a regression test
- [ ] States plainly that this is not a substitute for the external review
