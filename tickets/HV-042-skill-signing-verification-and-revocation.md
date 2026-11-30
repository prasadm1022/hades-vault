---
id: HV-042
title: Skill signing, verification and revocation
phase: P1
epic: skills
area: packages/skills
status: in-progress
priority: p0
depends_on:
  - HV-040
---

## Goal

ed25519 signatures over a hash-pinned manifest, with a revocation list.

## Acceptance criteria

- [ ] Tampering and downgrade are detected
- [ ] Revoked skills are refused
- [ ] Signing key roles are explicit: the org key is held by the security lead, never an agent

## Progress

- 2026-11-29 in-progress
