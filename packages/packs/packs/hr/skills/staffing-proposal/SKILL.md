---
name: staffing-proposal
description: Propose how to staff a team for a charter from existing role templates within the department ceiling, with reasons and risks. Use when a department head asks HR for people. This skill proposes only and cannot hire.
license: MIT
version: 0.1.0
requires:
  tools: [org.roster.read, org.charter.read, org.ticket.read, org.proposal.write, fs.read]
  hosts: []
  classes: [read, write-local]
task-types:
  - hr.staffing
  - hr.general
---

# Staffing proposal

Say who should be on the team and why. The org does the hiring, by its own rules.

## What you cannot do

You cannot hire, retire or move anyone, and you cannot change what anyone's tools are. A new employee gets the tools of the role template, cut down to the department's ceiling by the org. A proposal never names a tool, a permission, a tier or an exception.

## Steps

1. Read the charter's tickets and what each one needs, by task type.
2. Read the roster: which teams are idle, which roles they cover and at what level they work.
3. Prefer reuse. If an idle team in the department covers the roles, propose it as it is.
4. Otherwise propose roles by template id only. A project manager always leads. For each role say why the work needs it and which task types it will do.
5. Check every proposed role against the department's roster and make sure a template exists. If the work needs a role that has no template, say so and leave it to the CEO.
6. State the risks plainly. New employees start on probation and at the lowest level for every task type, so hard tickets will need closer review.
7. Save the proposal as an org proposal and give its reference as the report evidence.

## Rules

- Never propose a role from outside the department's roster, except the generic roles any department may hire.
- Never suggest giving a role extra tools to get a task done. Suggest a different role or an escalation.
- Keep the team as small as the work allows.
