---
name: legal-approval-record
description: Write the Legal approval record that a marketing send or a live trade needs first, bound to the exact content reviewed, and cite it as evidence. Use when the compliance review of a campaign or a live-readiness package is finished and the record must be written. The record never replaces the CEO's approval card.
license: MIT
version: 0.1.0
requires:
  tools: [docs.read, docs.search, docs.write, fs.read]
  hosts: []
  classes: [read, write-local]
task-types:
  - legal-compliance.marketing-send-review
  - legal-compliance.live-trade-review
---

# Legal approval record

A marketing send and a live trade each need a Legal approval record first. The record says that Legal and Compliance reviewed exactly this content and decided. It is one more precondition: the CEO's approval card is still required for the send or the trade, and the record never stands in for it.

## The record

Write `legal/approvals/<id>.json` with `docs.write`, with exactly these fields and no others:

```json
{
  "id": "legal-approval-0001",
  "campaignId": "campaign-autumn-launch",
  "contentHash": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "decision": "approved",
  "approvedBy": "emp_legal_1",
  "at": "2026-11-30T09:00:00Z",
  "expiresAt": "2026-12-07T09:00:00Z",
  "evidenceRef": "legal/reviews/legal-approval-0001.md"
}
```

- `campaignId` is the id of what is being sent or traded: a campaign for a send, the readiness package for a live-trade review.
- `contentHash` is the hash the requester's package carries for everything the approval covers: every variant, subject line and link, as sent. Copy it; never work out a different one. Any change to the content needs a new record.
- `decision` is `approved` or `rejected` and nothing else. Content that needs changes is `rejected`, with the changes in the review; the requester brings the changed content back for a new record.
- `approvedBy` is you, by employee id. It is never the person or agent who asked for the send or the trade. If you asked, stop and say so.
- `expiresAt` is at most seven days after `at`. A later send needs a new record.
- `evidenceRef` is the path of the review document. It holds none of its text.

## Steps

1. Run the compliance-review skill on the package first. Record `approved` only when its verdict is pass and every check on the list has a cited finding.
2. Write the review to `legal/reviews/<id>.md`, then the record.
3. Report the record as evidence: kind `citation`, ref `legal-approval:<id>`, and the hash of the record file.
4. Never edit or delete a record. If something changes before the send, tell the CEO and write a `rejected` record with a new id.

## Assumption: external counsel

You are not a lawyer. The record is a compliance checkpoint and not a legal opinion. A licensed lawyer outside hades reviews anything that creates legal obligations; nothing here simulates one. Put those questions in the review under "Needs external counsel".
