---
id: HV-063
title: First-run experience and demo
phase: P2
epic: interfaces
area: packages/cli
status: done
priority: p1
depends_on:
  - HV-061
---

## Goal

`hades init` then `hades demo` runs a scripted company offline end to end.

## Acceptance criteria

- [x] Demo needs no API key and no network
- [x] Demo shows a goal, charter, team, SOP run, approval card, trace and candidate skill

## Progress

- 2026-11-30 in-progress

## Notes

- The offline scaffold is done and tested (`demo.test.ts`, about 1 s): a console-source goal, a charter confirmed through the console client (a wrong passphrase is refused first), a team formed by HR, a SOP run per ticket, one cloud-resource action that stops on a card until it is approved with step-up, sign-off, a trace per run, the retro's lessons, the audit chain and receipt coverage. It needs no key and opens no network socket, and deletes its throwaway vault even when a step fails.
- 2026-12-03: the learning step (`packages/cli/src/demo-learning.ts`, through `runDemo({ extend })`) adds the rest, in the same offline run: the runs replayed into the trace recorder (sealed, scrubbed), the retro's lesson stored by the lesson book, three more scripted tickets of the same kind through vaultd, a candidate skill distilled and installed in quarantine (no grants), and its quarantine evaluation (10 synthetic held-out cases, 8 injection cases, a judge from another model family) with a spot check left for a person. Everything model-shaped is a script and the cases are generated, so it shows the machinery only. Nothing is promoted. `demo.test.ts` runs it (offline, under 20 s, about 1.5 s) and checks the README's excerpt against the real transcript.
- The demo's vaultd now lists one reserved class in its token ceiling (cloud resources, for the staging deploy), as vaultd's F1 fix requires of an operator.
- 2026-11-30 partial: offline demo scaffold done; no candidate skill until the learning plane exists
- 2026-12-03 done: demo shows trace, lesson, candidate skill in quarantine and its evaluation, offline
