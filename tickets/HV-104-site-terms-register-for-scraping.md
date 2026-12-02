---
id: HV-104
title: Site-terms register for scraping
phase: P5
epic: marketing
area: packages/packs
status: done
priority: p1
depends_on:
  - HV-102
gate: P5
---

## Goal

No scraping without a recorded review of the site's terms.

## Acceptance criteria

- [x] The fetch and browser tools refuse a host with no register entry when the skill declares scraping
- [x] Entries record reviewer, date and verdict

## Notes

Code in `packages/packs/src/compliance/terms-register.ts`, 21 tests in `test/compliance-terms.test.ts`: entries record host, reviewer, date, verdict, terms URL and notes; `ScrapeGate.check(host, skill)` refuses a host with no entry, a forbidden one, a needs-review one, a stale one (configurable age), a future-dated one and an invalid host, and audits each refusal. A skill declares scraping with a `scrape` or `crawl` segment in a `requires.tools` entry (`web.scrape`).

**Wired (HV-104 second pass).** The runtime has an optional `scrapePreflight(host, ctx)` hook (`packages/runtime/src/tools/preflight.ts`, 14 tests in `preflight.test.ts`): it is asked about every host a `net.fetch`, browser or crawl call (or any tool given a named URL argument) is about to touch, before the gateway, so a refused host reaches no vaultd and opens no card; a throw or any answer but `{ allow: true }` refuses; the runtime imports nothing from packs. The CLI builds the preflight from `ScrapeGate` and the reviewed register file `<home>/site-terms.json` (`packages/cli/src/scrape.ts`, handed to the runner by `buildRunner` and loaded by `hades run`); 18 tests in `packages/cli/test/scrape.test.ts` run the real `net.fetch` tool through the real agent loop and the real gate and show each refusal path (no entry, forbidden, needs-review, stale, future-dated, no readable host, userinfo trick, audit unavailable), that each refusal and allow is audited with the skill and reason, that nothing reaches the gateway on a refusal, and that runs with no scraping skill are not touched. A register file that is there but wrong stops `hades run` with exit 1 instead of being ignored.

Gaps: (1) which skill is "in use" is found by task type from the installed, verified skills in `<home>/skills` (or `CliContext.makeSkills`); the CLI has no command to install packs or skills yet, so by default no run declares scraping and the gate has nothing to refuse until a scraping skill is installed. (2) The preflight judges the host a call asks for, not where a redirect ends: `net.fetch` runs in vaultd, whose egress allowlist is the only check on a redirect target. (3) Nobody writes the register except a person editing the file; there is no console screen for it.

## Progress

- 2026-12-01 in-progress
- 2026-12-01 partial: terms register and scrape gate done; fetch and browser tools not wired
- 2026-12-01 in-progress
- 2026-12-02 done: scrape gate wired: runtime preflight hook, CLI register and gate, refusals tested through the real net.fetch tool
