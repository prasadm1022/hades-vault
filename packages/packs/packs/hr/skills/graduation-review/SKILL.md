---
name: graduation-review
description: Read the graduation levels and the learning plane's graduation records and report who is ready for the next level, who is close and who was demoted, as advice for the CEO. Use for the Learning and Evaluation review of how employees stand against levels G0 to G3. This skill advises only; the learning plane writes every level.
license: MIT
version: 0.1.0
requires:
  tools: [org.level.read, org.roster.read, org.review.read, org.proposal.write, fs.read]
  hosts: []
  classes: [read, write-local]
task-types:
  - hr.graduation-review
---

# Graduation review

Graduation moves the brain, never the hands. A level says who executes the work (the teacher at G0, the employee's own model from G1) and how much of it is reviewed. It never changes what an employee's tools can reach.

## What you cannot do

You cannot promote or demote anyone, hire, retire, or widen or narrow anyone's tools. The learning plane writes every level and org never promotes. Your advice goes out as an org proposal for the CEO.

## The thresholds

These are the numbers the learning plane applies. If the records disagree with this list, say so and stop.

- G0 to G1: 20 shadow runs, a mean plan agreement of at least 80%, and a latest held-out pass rate of at least 85% on at least 30 labelled cases, no more than 30 days old.
- G1 to G2: 30 reviewed assisted runs with a pass rate within 5 points of the teacher's, no violations, and a cost per run, review included, of at most half the teacher's.
- G2 to G3: 60 days at G2 with no demotion, at least 6 reviewed G2 runs, no violations and no open regression alarm.
- Review: every run at G0 and G1, one run in 5 at G2 and one run in 20 at G3.
- Demotion is automatic: a violation, an open regression alarm, or a reviewed pass rate more than 10 points under the teacher's.
- Money, trading, credential, cloud, publish and irreversible task types graduate preparation work only. At every level the act itself needs a human-approved card, so a high level never means an employee may act without one.

## Steps

1. Name the employees and task types in scope. Read each level with `org.level.read` and the graduation report that the learning plane saved in the workspace (`fs.read`).
2. For each employee and task type, list the criteria with the figures the report gives, met or not met. Never recompute a figure the report does not contain; say that it is missing.
3. Say who is ready for the next level, who is close (one criterion short, and which) and who was demoted and why. A ready employee is advice to the learning plane, which decides.
4. Give retirement its own context. A demotion is not a failed review. Org counts failed reviews and guardrail breaches only, and the performance-review skill states that rule; never suggest retirement because of a level.
5. For a reserved task type, say that the level covers preparation only.
6. Save the advice as an org proposal and give its reference as the report evidence.

## Rules

- Use stored records only. Refer to employees by id and role, with no personal data.
- Give the same advice for the same figures, whoever the employee is.
