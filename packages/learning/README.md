# @hades/learning

The learning plane: it records every run, turns failures into lessons and repeated successes into candidate skills, tests candidates in quarantine, moves them up a signed ladder, and moves a task type from the external teacher to the employee's own brain only after the employee passes held-out tests.

Status: first public release (v3.0.0), no external security review. The gate suites run on scripted models, so they test the machinery and not model quality. Nothing here shows that a real model learns anything. Do not describe this package as production-ready.

## What works

| Ticket | Module       | What it does                                                                                                                                                                                   |
| ------ | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HV-005 | `terms`      | Provider terms table (Claude Code, Codex, Qoder, open-weight, company) and `canRecordForLearning(executor)`. Every closed provider is unapproved by default; every row cites a URL and a date. |
| HV-070 | `recorder`   | `TraceRecorder`, a runtime `RunEventSink`: scrubbed schema v1 traces, the terms gate and taint decide `trainingAllowed`, sealed at rest by `TraceArchive` with a retention policy.             |
| HV-071 | `reviewer`   | `RunReviewer` and `LessonBook`: 0 to 3 lessons per run, held when the run was tainted, `unlocksAt` for trading, org's `LessonSink` implemented.                                                |
| HV-072 | `distiller`  | `Distiller`: three or more similar successes become a quarantined candidate skill; repeated multi-person flows become a candidate SOP.                                                         |
| HV-073 | `quarantine` | `QuarantineEvaluator`: no tools, held-out cases, a judge from another model family, an injection suite, and a human spot-check queue (`SpotCheckQueue`).                                       |
| HV-074 | `evalboard`  | `EvalBoard`: labelled held-out cases per task type, scores over time, regression alarm on a drop of more than 5 points, nightly re-scoring.                                                    |
| HV-075 | `promotion`  | `PromotionLadder`: confirmations from different employees, approval cards for department and company, signatures only from the security lead's registered key.                                 |
| HV-076 | `graduation` | `GraduationManager`: G0 to G3 per employee and task type, exact 1-in-5 and 1-in-20 review sampling, automatic demotion, preparation-only for reserved task types.                              |
| HV-077 | `strategy`   | `StrategyNotes`: versioned notes screened for taint, scanner findings and a golden set, with rollback and re-screening at use.                                                                 |
| HV-079 | `backlog`    | `BacklogGenerator`: low-risk draft tickets (read and draft-PR classes only) with a weekly cap.                                                                                                 |
| HV-080 | `report`     | `generateReport`: monthly teacher-dependence report as Markdown and JSON, review spend metered separately.                                                                                     |
| shared | `store`      | `LearningStore` with an in-memory and a `node:sqlite` implementation, one contract suite, idempotent migrations. `records` holds every persisted shape.                                        |
| shared | `screen`     | One screen for learned text (lessons, notes, candidate text): the skill scanner plus rules for URLs, hosts, widening hands, skipping a gate and secrets.                                       |

Memory (HV-078) is a separate package: [`@hades/memory`](../memory/README.md).

## How a run flows through it

```
run events --> TraceRecorder --scrub, gate, taint--> TraceArchive (sealed) --> RunReviewer --> LessonBook
                                                          |                                      (held if tainted)
                                                          +--> Distiller --> candidate (quarantine, no grants)
                                                                  QuarantineEvaluator <-- EvalBoard (held-out cases)
                                                                       | passed + spot check read by a person
                                                                       v
                                      PromotionLadder: personal -> team (2 independent confirmations + signature)
                                                       -> department -> company (approval card + signature)
GraduationManager <-- run results, EvalBoard scores, regression alarms  -->  level written to org through LevelPort
```

## Rules the tests pin

- **Terms gate.** A closed provider and plan is blocked until counsel's approval is on file with a reference to the written sign-off and is newer than the row's as-of date. Unknown providers and plans are blocked. Relabelling a closed teacher as `own` does not help. A third-party host of an open-weight model needs counsel too. When the gate blocks, the trace keeps only metadata (outcome, cost, executor); its steps are not stored.
- **Scrubbing.** Every string is scrubbed with the vault's scrubber before it is stored; the finished trace is scrubbed again and dropped if that changes anything. A planted secret never reaches the database file, even through an identity cipher.
- **Lessons.** Never more than 3 per run (property-tested), whoever writes them; none from a tainted trace is accepted; trading lessons carry `unlocksAt`; nothing with a URL, a host, a secret, an injection phrase or a way around a gate is stored.
- **Candidates.** Same task type and a similar step signature (longest common subsequence, 0.7); `grantLayer` is schema-limited to empty; installed in quarantine they get no tools and no network (tested against a real `SkillRegistry`). A trace the scrubber would still change is never read. A run that is a held-out case is never distilled, and the reverse.
- **Quarantine.** The judge's model family must differ from the executor's, checked before any call and on every reply. The judge can veto a pass but never rescue a failure. Failing any injection case rejects the candidate. A tool request fails the case.
- **Promotion.** Confirmations must come from employees the skill was not learned from, once each. The ladder holds public keys only: a promotion needs a signature that `verifySkill` accepts for the target level from an `org-security` key, so an agent, an author key, a forged or tampered signature all fail. Department and company need a card a person approved, for exactly that skill and level, used once.
- **Graduation.** G1: 20 shadow runs, mean plan agreement at least 80%, held-out pass rate at least 85% on at least 30 labelled cases. G2: 30 reviewed assisted runs within 5 points of the teacher, 0 violations, cost at most half including review. G3: 60 days at G2 without a demotion. Review is exactly 1 in 5 at G2 and 1 in 20 at G3. A violation, an open regression alarm or a quality drop demotes. Money, trading, credential, cloud, publish and irreversible task types are preparation-only: the act always needs a card.

## Wiring (what the CLI and org must do)

- Pass the vault's `scrub`, a `TraceCipher` over the vault's `FieldCipher` (or an `AesGcmCipher` with a key from vaultd), an `AuditPort`, an `ApprovalPort`, a `ModelPort` for the reviewer and judge, and a `Keyring` of public keys.
- Give `GraduationManager` a `LevelPort` that writes org's `levels` collection; org never promotes.
- Give the ladder a `PromotionApplier` over `SkillRegistry.promote`; the security lead's tooling supplies `signingKey` or a ready `signature`. Never put that key in an agent's process.
- Decide spot checks and clear held lessons only from the approval console, with a presence check.
- Feed `GraduationManager.recordRun` from the SOP engine (pass or fail, plan agreement, violation, cost).

## Real, simulated, and known gaps

Real: SQLite storage, AES-256-GCM sealing bound to the row, real ed25519 signatures through the skills package, the real skills scanner and eval harness, integer arithmetic for every threshold.

Simulated: every model call in the tests is scripted. The reviewer, the judge, the executor and the golden-set runs have only been exercised against fakes.

Gaps:

- **Terms table.** The rows say where the terms live and leave the legal facts `unknown`; counsel review (HV-006) is blocked on an outside party. The Qoder rows point at the site root.
- **Plan agreement and pass or fail per run** are supplied by the caller; nothing computes them from a trace. A confirmation proves a clean success of the same task type, not that the skill was loaded.
- **Distilled skills request no tools.** A human authors `requires` in a new version if the routine needs them. Bodies come from a template, not a model.
- **Injection suite.** Eight hand-written cases; passing them does not show a skill resists unknown attacks. Judges can be fooled.
- **No demotion or revocation flow for skills** in the ladder (use the skills package directly). No retention for lessons, candidates or scores.
- **Store.** Filters are equality only, no pagination; metadata and lessons are plaintext (only trace bodies are sealed).
- **Not built here:** the console that decides spot checks and clears held lessons, the CLI wiring, a real repository scanner for the backlog, scheduling of the nightly run and the monthly report, weight training (HV-114, deferred).

## Decisions

- **One door for learned text.** Lessons, notes and candidate text share `screenText`, so a rule added once applies everywhere.
- **Rejected lessons are not stored.** The cap of three then holds for rows as well as for accepted lessons; refusals are audited by rule id only.
- **Demotion is looser than promotion.** Promotion needs a pass rate within 5 points of the teacher; demotion waits for a drop of more than 10, so a new graduate is not demoted by the next unlucky run.
- **Exact sampling.** One run in every block of five or twenty is reviewed, at a position from a keyed hash, so the rate is exact and the position is not guessable.
- **Fail closed on both sides.** A promotion that the org cannot record does not happen; a demotion is recorded first and synced after.
- **Withhold, do not delete.** A blocked run keeps its metadata because operational cost and pass-rate records are not training material.

## Running the tests

```
npm run typecheck -- learning
npx vitest run packages/learning
npx eslint packages/learning && npx prettier --check packages/learning
```

Tests are deterministic and offline: a fake clock, sequential ids, scripted models, temp directories that are removed, fresh ed25519 keys per run. Planted secrets are built from parts at run time.
