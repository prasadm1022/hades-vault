---
id: HV-075
title: Promotion ladder
phase: P3
epic: learning
area: packages/learning
status: done
priority: p0
depends_on:
  - HV-073
  - HV-042
gate: P3
---

## Goal

Personal to team after 2 independent confirmations; department and company after review; promotions signed with the security lead's key, never an agent's.

## Acceptance criteria

- [x] Confirmations must come from different employees
- [x] Department and company promotion needs an approval card
- [x] An agent cannot sign (test)

## Progress

- 2026-11-30 in-progress

## Notes

- Code: `packages/learning/src/promotion.ts`; tests: `test/promotion.test.ts` (22, including a real `SkillRegistry` taking the skill from quarantine to team with the ladder's signature).
- Confirmations count only from employees the skill was not learned from, once each, on a recorded successful, untainted run of the same task type that started after the candidate existed. Personal to team also needs a human-approved spot-check sample (added beyond the ticket, as the evaluation queue exists for this).
- The ladder holds public keys only (the skills `Keyring`). The private key is a parameter of one call (`signingKey`) or a signature made elsewhere (`signature`); both are verified with `verifySkill` for the target level, so an unregistered key, an `author` key, a public key, a signature for other content or a tampered one is refused. A test pins that the module cannot read, generate or write keys.
- Department and company: `requestApproval` raises a `skill-promotion` card from stored facts; `complete` re-reads it, requires a human decision (not the requester or the plane), matching facts and a card not used before, then signs and moves the skill.
- Not done: no demotion or revocation flow (use the skills package's `demote` and revocation list directly); "the skill was used by this run" is not verifiable from a trace, so a confirmation proves a clean success of the same task type, not that the skill was loaded.
- 2026-11-30 done: promotion ladder, signature rules, approval cards, 22 tests
