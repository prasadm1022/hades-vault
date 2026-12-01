---
id: HV-101
title: Legal and Compliance pack
phase: P5
epic: packs
area: packages/packs
status: done
priority: p1
depends_on:
  - HV-083
---

## Goal

Compliance reviewer and policy analyst; legal approval is required before any marketing send or live trade.

## Acceptance criteria

- [x] Marketing sends and live orders cannot proceed without a Legal approval record (test)
- [x] External counsel is an assumption documented, not simulated

## Notes

Written fresh (no reuse sources).

- Pack: `counsel-assistant` role (the compliance reviewer and the policy analyst are skills of it: the Legal roster in `@hades/org` has one role besides the generic two); SOPs `compliance-review`, `contract-review`, `legal-approval-review`, `policy-analysis`; four skills. Hands are `docs.read`, `docs.search`, `docs.write` and `fs.read`; no network, no send, no signing.
- The record: the SOP gate can only ask for an `Evidence.kind`, and `@hades/schemas` has no `legal-approval` kind, so the dependent SOPs require a `citation` whose ref is `legal-approval:<id>` (the convention `src/compliance` already uses). The record has the shape of `LegalApprovalRecord`; the test parses the skill's example with that schema and runs the real `verifyLegalApproval` over it.
- Tests (`test/legal-compliance.test.ts`): Legal's own SOP, Treasury's `live-readiness-review` and Marketing's `email-campaign` and `content-publish` (HV-102, written by someone else to the same convention) require the citation at review and at deliver; without it at review the run never reaches deliver, without it at deliver nothing is delivered and the retro does not run (real SOP engine, scripted executor). The same file fails for any later Marketing SOP that claims `marketing.campaign` or `marketing.content` without the gate.
- "Live orders": there is no live order to gate (invariant 9). The gated thing is Treasury's live-readiness proposal; `evaluateLiveGates` takes the compliance sign-off as an evidence reference, and a test feeds it the record's ref. The send gate of HV-103 checks the record behind a citation for a send.
- Not done: the engine gates on evidence kind only, so nothing checks the record behind a citation in a SOP (the send gate does for a send); no `LegalApprovalPort` store reads `legal/approvals/<id>.json`; the planner puts Legal after the lead, so a ticket needing the record has to depend on the Legal ticket by hand; vetoes are raised by org, not by a pack tool. Scripted tests only.

## Progress

- 2026-12-01 partial: Legal pack and approval record done; Marketing send SOP not yet written
- 2026-12-01 done: Legal pack; record gate enforced on Legal, Treasury and Marketing SOPs
