---
id: HV-072
title: Skill and SOP distiller
phase: P3
epic: learning
area: packages/learning
status: done
priority: p0
depends_on:
  - HV-071
  - HV-040
gate: P3
---

## Goal

Three or more similar successes become a candidate skill; repeated multi-person flows become a candidate SOP.

## Acceptance criteria

- [x] Similarity is by task type and step signature
- [x] Candidates start in quarantine with an empty grant layer
- [x] Candidates never contain raw trace text that failed the scrubber

## Progress

- 2026-11-30 in-progress

## Notes

- Code: `packages/learning/src/distiller.ts`; tests: `test/distiller.test.ts` (14) and `test/integration.test.ts` (2, against the real `SkillRegistry`, `SkillLibrary` and org's `SopDefinition`/`SopRegistry`).
- Similarity is task type plus step signature (tool names in order, repeats collapsed, longest-common-subsequence ratio, default 0.7, three runs). Candidate skills have an empty `requires` and the record schema refuses a non-empty `grantLayer`. Installed in quarantine they get no tools and no network, and their body is flagged untrusted.
- Candidates are built only from clean successes the terms gate allows. A trace whose stored body the scrubber would still change is left out, argument fragments that look like URLs or hosts are dropped, and a candidate whose own text the scrubber would change is not created.
- Not done: bodies come from a fixed template, not a model; a distilled skill asks for no tools, so a human must author `requires` in a new version if the routine needs them; SOP stage mapping is positional (first segment to build, second to verify, the rest to review).
- 2026-11-30 done: distiller for skills and SOPs, 16 tests
