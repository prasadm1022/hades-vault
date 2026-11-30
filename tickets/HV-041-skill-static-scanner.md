---
id: HV-041
title: Skill static scanner
phase: P1
epic: skills
area: packages/skills
status: in-progress
priority: p0
depends_on:
  - HV-040
reuse:
  - mode: reference
    source: skills-vx
  - mode: adapt
    source: ai-engineering-from-scratch
---

## Goal

Static analysis of skills before install: exfiltration, remote execution, obfuscation, hidden or bidirectional unicode, injection phrases, undeclared network or permissions.

## Acceptance criteria

- [ ] A hostile corpus written for this repo (at least 25 samples) is flagged
- [ ] Benign skills pass
- [ ] Severity policy decides block, warn or allow
- [ ] Findings use the shared `ScanFinding` schema

## Progress

- 2026-11-29 in-progress
