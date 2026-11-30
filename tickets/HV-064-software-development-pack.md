---
id: HV-064
title: Software Development pack
phase: P2
epic: packs
area: packages/packs
status: done
priority: p0
depends_on:
  - HV-048
  - HV-040
gate: P2
reuse:
  - mode: new
---

## Goal

Role templates, SOPs and skills for feature and maintenance teams: TDD, debugging, review, issue to draft PR, PR review assistant, nightly smoke test.

## Acceptance criteria

- [x] Every skill passes the validator, scanner and license check
- [x] Skills declare the tools and classes they need
- [x] Pipelines are data the SOP engine can run

## Progress

- 2026-11-30 in-progress

## Notes

Written fresh. None of the projects listed earlier (superpowers, 100x-engineer-skill, skylos) were read or copied, so the reuse mode is `new`.

- Tests: `packages/packs/test/packs.test.ts` (every skill has no scanner finding at any level, license `MIT`, requests inside the ceiling), `engine.test.ts` (each SOP runs brief to retro through the real `SopEngine` on a scripted executor, and the evidence it adds is enforced) and `loader.test.ts`. `npm run check:license` passes.
- Software Development's ceiling has no `docs.*` tool, so the architect, reviewer and tester write notes with `fs.write` capped at a few calls per run. See the package README, Decisions.
- Production deploys: no template here holds `deploy.*`; Operations holds the deploy tools.
- `pr-review` and `smoke-test` task types are not produced by the keyword router; the CLI or a scheduler creates those tickets with an explicit task type.
- The tests run on a scripted executor, so they show the machinery and the data are consistent, not how well a model follows the skills.
- 2026-11-30 done: SW dev pack: 4 roles, 3 SOPs, 8 skills; loader, install and engine tests
