---
id: HV-004
title: Threat model
phase: P0
epic: foundations
area: knowledge/security
status: done
priority: p0
depends_on:
  - HV-003
---

## Goal

Write the threat model for vaultd, the gateway, skills, the learning plane and coding-agent intake, mapping each threat to a control and a ticket.

## Acceptance criteria

- [x] Covers prompt injection via tool output, hijacked coding-agent intake, malicious skills, poisoned lessons and strategy notes, SSRF through egress, receipt replay, audit tampering, approval fatigue
- [x] Every threat names the control and the ticket that implements it
- [x] Reviewed by the adversarial reviewer in wave 3

## Notes

`knowledge/security/threat-model.md` has 29 threats (T01 to T29). Checked on 2026-12-03 with a script: every row names a control, at least one ticket id that exists in `tickets/`, and a residual risk. The eight threats the criterion lists are T01 (prompt injection through tool output), T03 (hijacked coding-agent intake), T04 (malicious skills), T05 (poisoned lessons and strategy notes), T06 (SSRF and DNS rebinding), T07 (receipt replay), T09 (audit tampering) and T10 (approval fatigue).

The review: on 2026-12-03 a `security-reviewer` agent read the document against the code, the package READMEs and the tickets. It ran nothing, so a row it did not fault is not shown to work. It found about twenty claims that overstated what is wired, and the orchestrator checked each against the code before correcting it: `write-external` (git push, `gh`, HTTP writes) gets an automatic policy receipt and no card; repository files do not taint a run and no run calls the tool-less reader; `net.fetch` is the only broker user (git, `gh`, MCP servers and teacher CLIs open their own connections, and MCP servers are not sandboxed); no second approver is required by default; `hades approve` is a second approval surface; the console is served by `hades console`; passphrase change and recovery-key use are not exposed; plaintext at rest is wider than "memory and knowledge text"; the leak gate has 52 scenarios; actions are pinned by SHA; fuzzing runs nightly. Two threats were added: T28 (live order or withdrawal, Invariant 9) and T29 (vaultd's state rows are plain JSON). Findings that have no row of their own are filed under the table. The trust-kernel egress row, ADR 0007 (an update note), the open-decisions table and the F11 row of the internal review got matching fixes, and the `gh` tool's description no longer says "Needs approval".

Not done by this review: every row is still `partial`, defined in the document's header as "tickets done, but not wired everywhere or not the whole threat"; no external review has happened (HV-108, blocked).

## Progress

- 2026-12-01 partial: threats, controls and tickets written and checked; adversarial review open
- 2026-12-03 done: reviewed against the code; overstated claims corrected; T28 and T29 added
