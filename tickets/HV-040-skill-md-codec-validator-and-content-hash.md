---
id: HV-040
title: SKILL.md codec, validator and content hash
phase: P1
epic: skills
area: packages/skills
status: in-progress
priority: p0
depends_on:
  - HV-003
reuse:
  - mode: copy
    source: 100x-engineer-skill
  - mode: adapt
    source: skills
  - mode: adapt
    source: claudian
---

## Goal

Parse and write SKILL.md (front matter plus body) in the Agent Skills format with hades fields; validate and hash the whole skill directory.

## Acceptance criteria

- [ ] Round-trip parse and write is stable
- [ ] Validator rejects missing license, bad names and oversized descriptions
- [ ] Content hash covers every file and is order independent

## Progress

- 2026-11-29 in-progress
