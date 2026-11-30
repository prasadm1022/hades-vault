---
id: HV-063
title: First-run experience and demo
phase: P2
epic: interfaces
area: packages/cli
status: partial
priority: p1
depends_on:
  - HV-061
---

## Goal

`hades init` then `hades demo` runs a scripted company offline end to end.

## Acceptance criteria

- [x] Demo needs no API key and no network
- [ ] Demo shows a goal, charter, team, SOP run, approval card, trace and candidate skill

## Progress

- 2026-11-30 in-progress

## Notes

- The offline scaffold is done and tested (`demo.test.ts`, about 1 s): a console-source goal, a charter confirmed through the console client (a wrong passphrase is refused first), a team formed by HR, a SOP run per ticket, one cloud-resource action that stops on a card until it is approved with step-up, sign-off, a trace per run, the retro's lessons, the audit chain and receipt coverage. It needs no key and opens no network socket, and deletes its throwaway vault even when a step fails.
- Missing: the candidate skill. The learning plane is not in this package, so the demo prints the retro's lessons as candidates and says so. `runDemo({ extend })` hands the live world (vault, vaultd, org, events, lessons) to the step that adds it. The demo vault uses the test-strength key derivation so it runs in about a second.
- 2026-11-30 partial: offline demo scaffold done; no candidate skill until the learning plane exists
