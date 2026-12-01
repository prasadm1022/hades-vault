---
id: HV-106
title: Sales and Support pack
phase: P5
epic: packs
area: packages/packs
status: done
priority: p2
depends_on:
  - HV-102
---

## Goal

Support agent, CRM analyst, account manager once a product exists.

## Acceptance criteria

- [x] Role templates validate

## Notes

First thing cut if the schedule slips.

Delivered in the pass, so the ticket is no longer deferred. Written fresh; no reuse sources.

- Pack: `support-agent` role (the support agent, the CRM analyst and the account manager are skills of it, because the roster in `@hades/org` has one working role); SOPs `support-reply`, `refund-request`, `pipeline-review`, `account-outreach`; four skills.
- Role template: parsed with `RoleTemplate`, inside the ceiling, hireable into Sales and Support (`test/packs.test.ts`, `test/sales-support.test.ts`).
- Waits for a product: `departmentsByWeek` leaves the department out whatever the week until a product exists (tested); the pack runs nothing before that.
- Ceilings keep sends as drafts: the only outward tool is `email.draft` (read, write-local); a send tool is refused for the department with every class that could carry it. Refunds and discounts are requests for the CEO; no money class anywhere. Every SOP's build stage needs a citation of the approved knowledge article or CRM record, and fails without one.
- Not built: the `docs.*`, `crm.*` and `email.draft` tools, CRM and mailbox connectors (HV-097, HV-098), and a send path for customer replies. Consent and suppression data belong to Marketing's gate. Scripted tests only.

## Progress

- 2026-12-01 done: Sales and Support pack: support-agent, four SOPs and skills, drafts only
