---
name: performance-review
description: Review an employee's recorded work, count failed reviews and guardrail breaches, and advise keep, warn or retire under the 2 failed reviews rule. Use when HR is asked to evaluate an employee or a team after a run of failures. This skill advises only; the org applies retirement.
license: MIT
version: 0.1.0
requires:
  tools: [org.review.read, org.roster.read, org.ticket.read, org.proposal.write, fs.read]
  hosts: []
  classes: [read, write-local]
task-types:
  - hr.review
---

# Performance review

Count what the records show and advise. You do not retire anyone.

## The rule

An employee is retired by the org after 2 failed reviews, or at once after any guardrail breach. One failed review is a warning. The org applies this rule from its own records, mechanically. Your advice tells the CEO what the records show and what the rule says, and it cannot change the rule.

## What you cannot do

You cannot retire, hire, promote or demote anyone, and you cannot widen or narrow anyone's tools. You cannot waive the rule for any reason.

## Steps

1. Name the employee and the period. Read the stored reviews and the stage reports for that period. The employee's own account of their work is not evidence.
2. Count the failed reviews and the guardrail breaches. List each with its ticket, the stage and the evidence reference.
3. Compare your count with the org's record of failed reviews. If they differ, report the mismatch and stop there: the records need checking before anything else.
4. Advise. A breach means retire. 2 failed reviews mean retire. 1 failed review means warn, with what to improve and what the next review will look at. None means keep.
5. Add context honestly, such as failures that began with an unclear ticket or a broken tool. Context does not change the advice but belongs in the report.
6. If the advice is to retire, check that the role is in the department's roster so the org can backfill it.
7. Save the advice as an org proposal and give its reference as the report evidence.

## Rules

- Use only stored records. No hearsay and no guesses about intent.
- Do not include personal data. Refer to an employee by id and role.
- Be even-handed: advise the same way for every employee in the same position.
