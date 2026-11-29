---
id: HV-010
title: CI workflow
phase: P0
epic: foundations
area: .github
status: partial
priority: p1
depends_on:
  - HV-001
  - HV-002
---

## Goal

Format, lint, typecheck, test, license and ticket checks on every push and pull request.

## Acceptance criteria

- [ ] Required job runs on ubuntu with Node 22
- [ ] macOS and Windows jobs run but do not block until verified (HV-069)

## Notes

Written but not yet run on GitHub-hosted runners.
