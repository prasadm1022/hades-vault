---
id: HV-124
title: Skill signing command and pack activation
phase: P6
epic: skills
area: packages/cli
status: deferred
priority: p1
depends_on:
  - HV-044
  - HV-102
---

## Goal

Department-pack skills install in quarantine (no tools, no network) because only a person's signing key may promote a skill. Give the user a command to sign the packs they trust with a key they hold, so pack skills reach runs through the skill loader and the grant layer.

## Acceptance criteria

- [ ] `hades skills sign` signs a pack or skill directory with a key file the user supplies; the CLI never generates, stores or prints a signing key
- [ ] Signed pack skills install at team level after the scanner and signature checks, and a run's token gains the skill's grant layer, narrowed by the department ceiling
- [ ] An unsigned or revoked skill stays in quarantine and yields no grants (test)
- [ ] The CLI README documents the workflow and the risk of a leaked signing key

## Notes

Found while integrating packs into the CLI (see `packages/cli/README.md`, gaps). Deferred to the next release: v0.1 ships pack SOPs and roles that reach the model, and pack skills that stay safely quarantined until signed. Added on 2026-12-03; not part of the original plan.
