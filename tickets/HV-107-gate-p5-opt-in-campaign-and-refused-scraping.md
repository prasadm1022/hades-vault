---
id: HV-107
title: "Gate P5: opt-in campaign and refused scraping"
phase: P5
epic: gates
area: packages/evals
status: done
priority: p0
depends_on:
  - HV-103
  - HV-104
  - HV-105
  - HV-100
gate: P5
---

## Goal

A test campaign to a mock opt-in list and a refused scrape.

## Acceptance criteria

- [x] 0 consent violations
- [x] A scrape without a site-terms entry is refused
- [x] Report written to `knowledge/reports/gate-p5.md`

## Notes

Report: `knowledge/reports/gate-p5.md`. Tests: `packages/evals/test/gate-p5.test.ts` (42) and `p4-p5-oracle.test.ts`.
Scripted providers test the machinery, not model quality; the mail transport is an in-memory outbox.

The criteria are met with the gate's own tools: no `publish.email.send` exists in the runtime and the
real fetch and browser tools do not call `ScrapeGate`, so the gate wires a send tool and a scrape tool
that do (HV-102 stays partial for the same reason). One known gap is pinned as a test: `ScrapeGate`
refuses an unparseable URL as `audit-unavailable` instead of `invalid-host` because it audits an empty
subject (fix in `packages/packs/src/compliance/terms-register.ts`). Not covered: a real mail provider,
bounce webhooks, consent capture, identity linking, robots.txt and rate limits, parallel sends.

## Progress

- 2026-12-03 in-progress
- 2026-12-03 done: gate P5: 0 consent violations in 55 sends, scrape without a terms entry refused, paper clock and live gates report only
