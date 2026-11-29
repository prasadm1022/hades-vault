---
id: HV-109
title: Property tests and fuzzing for the vault interface
phase: P6
epic: hardening
area: packages/vaultd
status: todo
priority: p0
depends_on:
  - HV-026
gate: P6
---

## Goal

Fuzz request parsing, token handling, receipt redemption and the egress URL checks.

## Acceptance criteria

- [ ] fast-check suites with fixed seeds in CI plus a longer nightly run
- [ ] No crash, hang or policy bypass found in the run
- [ ] Found bugs become regression tests
