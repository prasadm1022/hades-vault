---
id: HV-069
title: Cross-OS CI verification
phase: P2
epic: foundations
area: .github
status: blocked-external
priority: p2
depends_on:
  - HV-010
---

## Goal

Verify the test suite and sandbox policy on macOS and Windows runners and make those jobs required.

## Acceptance criteria

- [ ] macOS and Windows jobs green on GitHub-hosted runners
- [ ] Path handling and socket/pipe differences covered by tests

## Notes

Needs GitHub-hosted runners; cannot be proven from the build container.
