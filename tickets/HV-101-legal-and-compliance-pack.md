---
id: HV-101
title: Legal and Compliance pack
phase: P5
epic: packs
area: packages/packs
status: partial
priority: p1
depends_on:
  - HV-083
---

## Goal

Compliance reviewer and policy analyst; legal approval is required before any marketing send or live trade.

## Acceptance criteria

- [ ] Marketing sends and live orders cannot proceed without a Legal approval record (test)
- [x] External counsel is an assumption documented, not simulated

## Notes

Written fresh (no reuse sources).

- Pack: `counsel-assistant` role (the compliance reviewer and the policy analyst are skills of it: the Legal roster in `@hades/org` has one role besides the generic two); SOPs `compliance-review`, `contract-review`, `legal-approval-review`, `policy-analysis`; four skills. Hands are `docs.read`, `docs.search`, `docs.write` and `fs.read`; no network, no send, no signing.
- The record: the SOP gate can only ask for an `Evidence.kind`, and `@hades/schemas` has no `legal-approval` kind, so the dependent SOPs require a `citation` whose ref is `legal-approval:<id>` (the convention `src/compliance` already uses). The record has the shape of `LegalApprovalRecord`; the test parses the skill's example with that schema and runs the real `verifyLegalApproval` over it.
- Tests (`test/legal-compliance.test.ts`): Legal's own SOP and Treasury's `live-readiness-review` require the citation at review and at deliver; without it at review the run never reaches deliver, without it at deliver nothing is delivered and the retro does not run (real SOP engine, scripted executor). The same file requires the citation at deliver of any Marketing SOP that claims `marketing.campaign` or `marketing.content`.
- Left unticked: "Marketing sends ... cannot proceed". There is no Marketing pack yet (HV-102), so no Marketing SOP was run; the rule is enforced on one the day it lands, and the send gate of HV-103 checks the record itself. There is no live order to gate (invariant 9); the live-trade review gates Treasury's readiness proposal.
- Not done: the engine gates on evidence kind only, so nothing checks the record behind a citation in a SOP (the send gate does for a send); no `LegalApprovalPort` store reads `legal/approvals/<id>.json`; the planner puts Legal after the lead, so a ticket needing the record has to depend on the Legal ticket by hand; vetoes are raised by org, not by a pack tool. Scripted tests only.

## Progress

- 2026-12-01 partial: Legal pack and approval record done; Marketing send SOP not yet written
