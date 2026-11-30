---
name: release-security-review
description: Decide whether a release passes the security gate or should be vetoed, from the scan reports and the threat model for that exact commit, and write the verdict with its reasons. Use when a release or a security-sensitive change is about to be delivered and Security has the veto.
license: MIT
version: 0.1.0
requires:
  tools: [fs.read, scan.report]
  hosts: []
  classes: [read, write-local]
task-types:
  - security.security-review
---

# Release security review

Security can stop a release. Use that power carefully and explain every use of it.

## Steps

1. Name the release and its exact commit. Reports for any other commit do not count.
2. Collect the evidence for that commit: the dependency, code and secret scan reports, the web baseline report if the release exposes a service, and the threat model if the change adds an entry point.
3. Check the evidence is complete and current. A missing report, a scan that did not run or a scanner that was not pinned is not a pass. It is a gap to close before a verdict.
4. Apply the gate. A veto is recommended if any of these holds: a critical finding is open; a high finding with a known fix is open and has no accepted-risk note from the CEO; a secret is committed; a required report is missing or is for another commit.
5. Write the verdict: pass, or recommend a veto. List every finding behind it with its place and its fix, and the evidence you checked.
6. If you recommend a veto, say exactly what would lift it, such as the fix, a new scan or the CEO's decision.

## Rules

- You recommend. The veto is raised through the org by the department, and only the CEO can override it, on a card that names who vetoed and why. You cannot waive a finding or override a veto.
- Do not weaken the gate to meet a date. If the date matters, say what it costs to move it.
- Reasons are plain and checkable. No scare wording, no vague risk.
- Never copy secret values or exploit details into the verdict.
