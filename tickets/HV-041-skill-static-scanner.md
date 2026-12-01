---
id: HV-041
title: Skill static scanner
phase: P1
epic: skills
area: packages/skills
status: done
priority: p0
depends_on:
  - HV-040
reuse:
  - mode: reference
    source: skills-vx
  - mode: reference
    source: ai-engineering-from-scratch
---

## Goal

Static analysis of skills before install: exfiltration, remote execution, obfuscation, hidden or bidirectional unicode, injection phrases, undeclared network or permissions.

## Acceptance criteria

- [x] A hostile corpus written for this repo (at least 25 samples) is flagged
- [x] Benign skills pass
- [x] Severity policy decides block, warn or allow
- [x] Findings use the shared `ScanFinding` schema

## Notes

- 62 hostile samples in `packages/skills/test/corpus.ts`, each with its expected rule id and minimum severity, cover all 19 rules; 10+ benign samples in `test/benign.ts` must scan clean. Checked in `packages/skills/test/scanner.test.ts`, which also parses every finding with the shared `ScanFinding` schema and covers the severity policy per level.
- Gap: the corpus was written together with the rules, so it shows the rules do what was intended, not that unknown attacks are caught. The scanner is pattern based and cannot see run-time behaviour.

## Progress

- 2026-11-29 in-progress
- 2026-11-30 done: scanner with 62-sample hostile corpus, benign set and level policy
