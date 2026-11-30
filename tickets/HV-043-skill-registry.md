---
id: HV-043
title: Skill registry
phase: P1
epic: skills
area: packages/skills
status: done
priority: p1
depends_on:
  - HV-042
  - HV-041
---

## Goal

Install, upgrade and roll back skills by semver at each level (quarantine, personal, team, department, company).

## Acceptance criteria

- [x] Install requires a passing scan and a valid signature for team level and above
- [x] Level changes are explicit operations
- [x] Pinning and rollback work

## Notes

- 45 tests in `packages/skills/test/registry.test.ts`: scan and signature refusals at each level, atomic install (failed commit, failed state write, source changed mid-install), explicit `promote`/`demote`, pinning, rollback, removal, at-rest tampering, revocation after install.
- Gap: one writer at a time, no lock file; the scan decision and signer are kept in `state.json` but not written to the vault audit chain.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: registry with atomic install, promote/demote, pin and rollback
