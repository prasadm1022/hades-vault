---
id: HV-040
title: SKILL.md codec, validator and content hash
phase: P1
epic: skills
area: packages/skills
status: done
priority: p0
depends_on:
  - HV-003
reuse:
  - mode: reference
    source: 100x-engineer-skill
  - mode: reference
    source: skills
  - mode: reference
    source: claudian
---

## Goal

Parse and write SKILL.md (front matter plus body) in the Agent Skills format with hades fields; validate and hash the whole skill directory.

## Acceptance criteria

- [x] Round-trip parse and write is stable
- [x] Validator rejects missing license, bad names and oversized descriptions
- [x] Content hash covers every file and is order independent

## Notes

- Round trip, rejection cases and generated manifests: `packages/skills/test/codec.test.ts`. Content hash (golden value, order independence, any-byte change, rename, add, remove, symlink and size refusals): `packages/skills/test/files.test.ts`.
- The hash covers the path and bytes of every file except `SKILL.sig.json`.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: SKILL.md codec, validator and order-independent content hash
