---
id: HV-004
title: Threat model
phase: P0
epic: foundations
area: knowledge/security
status: todo
priority: p0
depends_on:
  - HV-003
---

## Goal

Write the threat model for vaultd, the gateway, skills, the learning plane and coding-agent intake, mapping each threat to a control and a ticket.

## Acceptance criteria

- [ ] Covers prompt injection via tool output, hijacked coding-agent intake, malicious skills, poisoned lessons and strategy notes, SSRF through egress, receipt replay, audit tampering, approval fatigue
- [ ] Every threat names the control and the ticket that implements it
- [ ] Reviewed by the adversarial reviewer in wave 3
