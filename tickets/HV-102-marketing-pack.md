---
id: HV-102
title: Marketing pack
phase: P5
epic: packs
area: packages/packs
status: in-progress
priority: p1
depends_on:
  - HV-101
reuse:
  - mode: reference
    source: headcount
  - mode: integrate
    source: BillionMail
---

## Goal

Content, social listening and campaigns; opt-in lists only; posts approved until a channel policy exists.

## Acceptance criteria

- [x] Every publish is class `publish` and needs a card
- [ ] Social listening digest runs every 6 hours on a schedule
- [x] No scraping where site terms forbid it

## Notes

Done and tested (`packages/packs/test/marketing-pack.test.ts`, `marketing-sop.test.ts`, plus the generic pack tests): the marketer's three post and send tools hold class `publish` and nothing else, the department's `approvalRequired` lists it, the ceiling is unchanged, a delivery stage that stops for a card does not complete until a person approves it, and `content-publish` and `email-campaign` cannot reach `deliver` without a legal-approval citation. The pack holds no scraping, fetch or browser tool and its ceiling refuses one.

Not done:

- **The 6-hour schedule is declared but nothing runs it.** There is no scheduler in the repository, and neither `SopDefinition` nor `pack.json` has a schedule field. `social-listening-digest` carries the cadence in its title and brief (a ticket per 00:00, 06:00, 12:00 and 18:00 UTC slot, gaps reported, no backfill) and a test checks that. That criterion stays unticked until a scheduler creates those tickets.
- `legal-approval` is not an `Evidence.kind` in `@hades/schemas` and a SOP can only name those, so the SOPs ask for a `citation` with ref `legal-approval:<id>`; the real check is `SendGate` (HV-103). Adding the kind to the schema and to `producibleKinds` would make it native.
- The `publish.*` tools do not exist yet; the gateway enforces the card for them.
- One roster role (`marketer`): the content, social and campaign sub-teams are its skills.
- Edited outside the owned paths: one line in `test/packs.test.ts` (`RESERVED_ALLOWED`), the documented step for a role that holds a reserved class.

## Progress

- 2026-12-01 in-progress
- 2026-12-01 partial: marketing pack; the 6-hour schedule is declared, no scheduler exists
- 2026-12-01 in-progress
