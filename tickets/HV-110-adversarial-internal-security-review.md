---
id: HV-110
title: Adversarial internal security review
phase: P6
epic: hardening
area: knowledge/security
status: done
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
- [x] Every high finding fixed with a regression test
- [x] States plainly that this is not a substitute for the external review

## Notes

- Four internal passes (F1 to F24). The seven high findings (F1 to F4, F15, F16, F20) are each fixed with a regression test that reproduces the attack (`vaultd/test/ceiling`, `taint-scope`, `card-binding`, `second-approver`; `runtime/test/git-bare-repo`, `git-hardening`, `git-dotgit`).
- Done means the ticket's criteria hold, not that the trust kernel is safe. Each pass found something the one before missed, so more is likely. The review's own "Not yet reviewed" list (vault beyond the secret store, the path-check-then-open race, MCP trust, scanner evasion, egress races) and the leads under each pass are still open: they are the brief for the external review (HV-108), which is blocked on someone outside this repository.
- Accepted residual risks stay recorded: F9, F13, F19, F23.

## Progress

- 2026-12-03 done: fourth pass (F20 to F24) fixed or recorded; every high finding has a regression test
