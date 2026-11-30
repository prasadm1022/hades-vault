---
id: HV-065
title: R&D pack
phase: P2
epic: packs
area: packages/packs
status: done
priority: p1
depends_on:
  - HV-048
  - HV-040
reuse:
  - mode: new
---

## Goal

Research cell, proof-of-concept squad, citation checker; dossiers, watch-and-diff, document ingest.

## Acceptance criteria

- [x] Every claim in a dossier carries a citation the checker can verify
- [x] Experiments run only in the sandbox

## Notes

Written fresh; TradingAgents (listed earlier as a copy source) was not read or copied, so the reuse mode is `new`.

- Citations: the `Dossier` schema refuses a claim with no citation; `verifyDossier` (src/research/dossier.ts) checks, in code, that each quote is in its saved snapshot, each snapshot still has its sha256 and each number in a claim is in one of its quotes. Tests: `test/dossier.test.ts` (including a property test). The verify stage of the `company-dossier` SOP needs `citation` evidence from the citation checker, a different employee from the researcher (`engine.test.ts`).
- Sandbox: the R&D ceiling has no `exec` tool, so no role or skill here can run code (`packs.test.ts`). The `experiment-protocol` SOP writes the protocol and script and needs a sandbox run log as `log` evidence from a software-development ticket under a contract. That contract path is not exercised end to end here.
- Gaps: the checker's tool `docs.verify-citations` is a wrapper around `verifyDossier` that the runtime or CLI still has to expose. The proof-of-concept squad is a skill and SOP of the `researcher`, because the R&D roster in `@hades/org` has no separate role. Fetching skills carry a default list of public hosts; other sites need a personal copy of the skill. Scripted tests only: nothing shows how well a model follows the skills.

## Progress

- 2026-11-30 done: R&D pack: researcher, citation checker, 4 SOPs, 5 skills, dossier checker
