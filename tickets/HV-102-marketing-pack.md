---
id: HV-102
title: Marketing pack
phase: P5
epic: packs
area: packages/packs
status: partial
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
- [x] Social listening digest runs every 6 hours on a schedule
- [x] No scraping where site terms forbid it

## Notes

Done and tested (`packages/packs/test/marketing-pack.test.ts`, `marketing-sop.test.ts`, plus the generic pack tests): the marketer's three post and send tools hold class `publish` and nothing else, the department's `approvalRequired` lists it, the ceiling is unchanged, a delivery stage that stops for a card does not complete until a person approves it, and `content-publish` and `email-campaign` cannot reach `deliver` without a legal-approval citation. The pack holds no scraping, fetch or browser tool and its ceiling refuses one.

Not done:

- **The 6-hour schedule now runs from one timer entry, offline.** `social-listening-digest.json` declares `"schedule": "every 6h"` (an optional field of `SopDefinition`, validated by org's `parseSchedule`); `dueRuns` in `@hades/org` (30 tests, pure, all UTC) says which slots are due, reports missed slots as a gap and never backfills; `hades schedule enable | run-due` (`packages/cli/src/cmd/schedule.ts`, 11 tests) opens one ticket per slot (`tk_sched_<sop>_<slot>`, under a charter a person bound; a retry cannot double it). What closed the gap that a scheduled marketing ticket could not run in the CLI: the CLI now loads every pack at startup (`packages/cli/src/packs.ts`: `loadAllPacks`, then `installPacks`, so the `marketer` role goes over the built-in roles, the pack's SOPs into org's SOP registry and its skills into `<home>/skills` in quarantine; a pack the loader refuses stops `run`, `packs list` and `schedule` with its message, before vaultd is asked anything), `hades run <ticket>` staffs and runs the ticket under the pack's SOP, and `hades schedule run-due --run` opens the due slots and runs them in one call (tickets run after the schedule lock is released; a slot's ticket goes to the charter's own free team instead of hiring one every six hours). Tested in `packages/cli/test/packs.test.ts`: four timer calls with a fake clock and a scripted model (the slot runs; a second call inside it does nothing; the next slot, six hours on, runs; after a two-day gap only the current slot runs and six are reported as gaps; one team and three employees throughout), a marketing ticket staffed with `marketer` plus the built-in project manager and reviewer, the pack's procedure in the model's prompt, and a malformed pack (above the ceiling, an unlisted file) refusing startup with nothing installed or started. `hades packs list` shows what each pack adds.
- **Why this stays `partial`: what the test does not show.** (1) The timer is the user's: this program starts no daemon, and the clock in the test is a fake. (2) The model is a script; nothing here has run the digest against a real model. (3) A real digest has nothing to read: its search tool, `publish.social.search`, is a `publish.*` tool and no runtime offers one (next item), so a real run can only report a gap. (4) Installed is not used: the skills are in the registry in quarantine, but no run loads a skill's body or a skill grant layer yet, so the role and the SOP's stage instructions reach the model and the skills do not. (5) An unattended run is not recorded for learning unless the vault passphrase is piped in.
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
- 2026-12-03 partial: marketing digest runs from one timer entry (schedule run-due --run) with the pack's role and SOP, offline and scripted; no listening tool or real model yet
