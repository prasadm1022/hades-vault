---
id: HV-004
title: Threat model
phase: P0
epic: foundations
area: knowledge/security
status: partial
priority: p0
depends_on:
  - HV-003
---

## Goal

Write the threat model for vaultd, the gateway, skills, the learning plane and coding-agent intake, mapping each threat to a control and a ticket.

## Acceptance criteria

- [x] Covers prompt injection via tool output, hijacked coding-agent intake, malicious skills, poisoned lessons and strategy notes, SSRF through egress, receipt replay, audit tampering, approval fatigue
- [x] Every threat names the control and the ticket that implements it
- [ ] Reviewed by the adversarial reviewer in wave 3

## Notes

`knowledge/security/threat-model.md` has 25 threats (T01 to T25). Checked on 2026-12-01 with a script: every row names a control, at least one ticket id that exists in `tickets/`, and a residual risk. The eight threats the criterion lists are T01 (prompt injection through tool output), T03 (hijacked coding-agent intake), T04 (malicious skills), T05 (poisoned lessons and strategy notes), T06 (SSRF and DNS rebinding), T07 (receipt replay), T09 (audit tampering) and T10 (approval fatigue).

Open: the third criterion. The document has not been reviewed by the adversarial reviewer, which is the internal adversarial review in HV-110 (todo), and no external review has happened (HV-108, blocked). The status labels in the threat table are a snapshot from 2026-11-30 and are stale for rows whose tickets have since finished; refresh them when the review runs.

## Progress

- 2026-12-01 partial: threats, controls and tickets written and checked; adversarial review open
