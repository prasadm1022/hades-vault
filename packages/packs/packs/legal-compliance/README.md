# Legal and Compliance pack

A compliance reviewer and a policy analyst for one `counsel-assistant` role. Legal reviews against
written rules, writes cited memos and the **Legal approval record** that a marketing send or a live
trade needs first, and drafts documents. It never signs, accepts or sends anything. Not counsel, not
legal advice; pre-release, no external review.

| Part   | What                                                                                                                                                                                                                    |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Role   | `counsel-assistant` (the Legal roster in `@hades/org` is `project-manager`, `counsel-assistant`, `reviewer`, so compliance review and policy analysis are skills of this one role)                                      |
| SOPs   | `compliance-review` (department default, `.compliance-check`), `contract-review` (`.contract-review`), `legal-approval-review` (`.marketing-send-review`, `.live-trade-review`), `policy-analysis` (`.policy-analysis`) |
| Skills | `compliance-review`, `policy-analysis`, `contract-review`, `legal-approval-record`                                                                                                                                      |

Hands: `docs.read`, `docs.search`, `docs.write` and `fs.read`. No network, no email, no `fs.write`.
Legal can veto; only the CEO can override (the org's veto desk, covered by the generic engine test).

## The Legal approval record

The Legal guardrail is "must approve before any marketing send or live trade". Two things carry it.

**The evidence a gate asks for.** `Evidence.kind` in `@hades/schemas` has no `legal-approval` kind,
and a pack cannot add one (it also cannot gate on `approval`: the engine drops those). So the SOPs
that depend on Legal ask for a `citation` whose `ref` is `legal-approval:<record id>`
(`LEGAL_APPROVAL_REF_PREFIX` in `src/compliance`). The dependent SOP requires it at **review**, where
the reviewer reads the record and cites it, and again at **deliver**. With no citation at review the
ticket never reaches deliver; `legal-approval-review` and Treasury's `live-readiness-review` do this
and `test/legal-compliance.test.ts` runs both through the SOP engine. It runs Marketing's `email-campaign` and `content-publish` the same way, and fails for any later
Marketing SOP that sends or publishes without the gate.

**The record itself.** The shape is the one the send gate checks (`LegalApprovalRecord`): `id`,
`campaignId`, `contentHash`, `decision` (`approved` or `rejected`), `approvedBy`, `at`, `expiresAt`
and `evidenceRef`. `legal-approval-record` writes it to `legal/approvals/<id>.json`, with the review
at `legal/reviews/<id>.md`. The test parses the skill's example with the real schema and runs the
gate's `verifyLegalApproval` over it: content changed, wrong campaign, requester as approver,
expired and rejected are each refused. `campaignId` holds the readiness package id for a live-trade
review.

The record is one more precondition. The CEO's approval card is still required for the send or the
order, and nothing here substitutes for it.

## External counsel is an assumption, not simulated

A licensed lawyer outside hades is assumed to review anything that creates legal obligations: a
contract, an indemnity, a reading of a law, a jurisdiction question. The pack does not simulate
counsel and does not answer those questions: every skill says it is not legal advice and puts such
questions in a "Needs external counsel" list. There is no tool, host or integration for counsel.

## Known gaps

- **Nothing checks the record behind the citation.** The engine gates on evidence kind only, so a
  citation with any ref passes it. The send gate (`SendGate`) checks the record for sends. For a
  live trade nothing consumes it yet: no live order exists (invariant 9), and
  `evaluateLiveGates` takes the compliance sign-off as an evidence reference only.
- **No record store.** `LegalApprovalPort` needs something that reads `legal/approvals/<id>.json`;
  the CLI would wire it. `LegalApprovalLedger` is the in-memory stand-in.
- **The planner puts Legal after the lead.** Org plans veto holders as reviewers of the lead's
  work, so a ticket that needs the record at deliver has to depend on the Legal ticket by hand.
- **Raising a veto is not a pack tool.** The Legal ceiling has no `org.*` tool; a blocking finding is
  a failed review with a verdict, and the veto desk is org's.
- **The tools do not exist yet** (`docs.*` as named here). Scripted tests only.

## Decisions

- **Review stage and deliver stage both need the citation**, so the reviewer, who is independent of
  the builder, has looked at the record before anything is delivered.
- **Two decisions, not three.** The gate knows `approved` and `rejected`; content that needs
  changes is rejected, with the changes in the review, and comes back for a new record.
- **Short expiry.** A record lasts at most seven days, so an approval does not outlive the content.
