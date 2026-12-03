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

- **The 6-hour schedule: the due-time logic and the ticket-per-slot step now exist; the digest still does not run by itself.** `social-listening-digest.json` declares `"schedule": "every 6h"` (a new optional field of `SopDefinition`, validated by org's `parseSchedule`). `dueRuns(now, schedules, lastRuns)` in `@hades/org` (`src/schedule.ts`, 30 tests, pure, no cron library; `every <n>m|h|d` and `daily HH:MM UTC`, all UTC) answers which schedules are due, reports missed slots as a gap and never backfills. `hades schedule list | run-due | enable | disable` (`packages/cli/src/cmd/schedule.ts`, 11 tests against a real vaultd and org store with a fake clock): `run-due` is what the user's cron or systemd timer calls (the CLI starts no daemon) and opens one ticket per due slot (`tk_sched_<sop>_<slot>`, so a retry cannot double it, under a charter a person bound with `schedule enable`, which needs a terminal and an active charter of the SOP's department), records the slot in `<home>/schedule-state.json` (0600, atomic, one run at a time by a lock file, a damaged record stops it), and audits each opened slot. A schedule nobody enabled, or whose charter is no longer active, opens nothing. What is missing: nothing executes those tickets by itself. `hades run <ticket>` runs one, but the CLI does not install the packs' roles (`ctx.makeRoles` is the seam), so HR cannot staff a marketing team there yet; the criterion stays unticked until the digest runs end to end from a timer. The SOP definitions for `schedule` come from the packs directory of a source checkout (or `ctx.makeSops`); a bundled `hades.mjs` has none beside it and says so.
- `legal-approval` is not an `Evidence.kind` in `@hades/schemas` and a SOP can only name those, so the SOPs ask for a `citation` with ref `legal-approval:<id>`; the real check is `SendGate` (HV-103). Adding the kind to the schema and to `producibleKinds` would make it native.
- The `publish.*` tools do not exist yet; the gateway enforces the card for them.
- One roster role (`marketer`): the content, social and campaign sub-teams are its skills.
- Edited outside the owned paths: one line in `test/packs.test.ts` (`RESERVED_ALLOWED`), the documented step for a role that holds a reserved class.

## Progress

- 2026-12-01 in-progress
- 2026-12-01 partial: marketing pack; the 6-hour schedule is declared, no scheduler exists
- 2026-12-01 in-progress
- 2026-12-02 partial: schedule helper, SOP cadence and run-due ticket-per-slot done; digest does not run unattended until packs' roles are installed in the CLI
- 2026-12-03 in-progress
