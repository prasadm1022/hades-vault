---
id: HV-090
title: Full HR pack
phase: P4
epic: packs
area: packages/packs
status: partial
priority: p2
depends_on:
  - HV-066
  - HV-076
---

## Goal

Talent, Learning and Evaluation, and Performance teams; retirement on advice.

## Acceptance criteria

- [x] Retirement follows the 2-failed-reviews rule
- [x] HR cannot widen any employee's hands

## Notes

Delivered together with the HR pack of HV-066. Partial because HV-076 (graduation levels) is not built, so the Learning and Evaluation work cannot yet use graduation data.

- Retirement: the `performance-review` skill states the rule and advises keep, warn or retire from stored records; it has no tool that retires anyone. A test checks the number written in the skill equals `MAX_FAILED_REVIEWS` from `@hades/org`, which is the number org applies. The advice goes out as an org proposal; org applies the rule itself.
- Hands: no HR role or skill holds a tool that hires, retires, grants or widens (the loader refuses such names for every pack), the HR tools are reads plus `org.proposal.write`, and `SopDefinition` has no permission field.
- Teams: Talent is `hr-talent`; Learning and Evaluation and Performance are both `learning-reviewer`, because the HR roster has no separate performance role (see HV-066 notes).
- Not done: lessons are proposals only, with nothing consuming them until the learning plane exists; scripted tests only.

## Progress

- 2026-11-30 partial: HR pack delivered with HV-066; waits on graduation levels (HV-076)
