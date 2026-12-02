---
id: HV-104
title: Site-terms register for scraping
phase: P5
epic: marketing
area: packages/packs
status: in-progress
priority: p1
depends_on:
  - HV-102
gate: P5
---

## Goal

No scraping without a recorded review of the site's terms.

## Acceptance criteria

- [ ] The fetch and browser tools refuse a host with no register entry when the skill declares scraping
- [x] Entries record reviewer, date and verdict

## Notes

Code in `packages/packs/src/compliance/terms-register.ts`, 21 tests in `test/compliance-terms.test.ts`: entries record host, reviewer, date, verdict, terms URL and notes; `ScrapeGate.check(host, skill)` refuses a host with no entry, a forbidden one, a needs-review one, a stale one (configurable age), a future-dated one and an invalid host, and audits each refusal. A skill declares scraping with a `scrape` or `crawl` segment in a `requires.tools` entry (`web.scrape`).

**Partial: the first criterion is unticked.** The fetch and browser tools are not in this package and the runtime has no hook that calls the gate, so nothing refuses at the tool yet. The tool wrapper has to call `ScrapeGate.check` or `checkUrl` with the calling skill's manifest. Today no department ceiling holds a scrape tool, so the pack loader refuses a scraping skill earlier; the gate is the second lock.

## Progress

- 2026-12-01 in-progress
- 2026-12-01 partial: terms register and scrape gate done; fetch and browser tools not wired
- 2026-12-01 in-progress
