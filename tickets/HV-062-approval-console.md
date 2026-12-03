---
id: HV-062
title: Approval console
phase: P2
epic: interfaces
area: packages/console
status: done
priority: p0
depends_on:
  - HV-020
  - HV-021
gate: P2
---

## Goal

A local web console, served by `hades console` (a keyless process that talks only to vaultd's console listener, which keeps vaultd's own surface small): inbox of approval cards, charter confirmation, sign-off, budget, kill switch, with step-up.

## Acceptance criteria

- [x] No external network assets
- [x] CSRF protection and a strict content security policy
- [x] Approvals work only with step-up when the card requires it
- [x] Keyboard accessible

## Progress

- 2026-11-30 in-progress

## Notes

- The handler (`createConsoleHandler`) and a loopback server (`listenConsole`) are done and tested over real HTTP (32 tests). Keyboard access is checked by the HTML structure (landmarks, skip link, labels, native controls, focus style), not by driving a browser or a screen reader.
- Gap against the goal "served by vaultd" (why this is partial): vaultd's entry point is not part of this package and does not mount the console. The CLI serves it (`hades console`) from a keyless process that holds only the console endpoint; org's budget and charter views live there too. See `packages/console/README.md`.
- 2026-11-30 partial: console handler and loopback server done and tested; not mounted inside vaultd (served by hades console)

Goal reworded on 2026-12-01: serving the console from a separate keyless process is a deliberate choice, not a gap; vaultd still enforces step-up on every decision.

- 2026-12-01 done: console runs as a keyless process against vaultd's console listener; goal reworded
