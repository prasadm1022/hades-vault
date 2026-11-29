---
id: HV-121
title: Pre-release audit
phase: REL
epic: release
area: scripts
status: todo
priority: p0
depends_on:
  - HV-118
  - HV-119
  - HV-110
---

## Goal

Scan the tree and history for secrets and personal data, run the license check and dependency review.

## Acceptance criteria

- [ ] No secret, token, personal email or local path in any tracked file
- [ ] License check passes
- [ ] THIRD_PARTY_NOTICES.md complete
- [ ] Known limitations listed in the release notes
