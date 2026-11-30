---
name: product-brief
description: Write a one-page product brief with the user problem, who has it, scope and non-goals, and acceptance criteria a team can build and test. Use when a goal is about a product or a feature and needs a brief before planning starts.
license: MIT
version: 0.1.0
requires:
  tools: [org.charter.read, org.proposal.write, docs.read, docs.write]
  hosts: []
  classes: [read, write-local]
task-types:
  - executive.intake
  - executive.planning
---

# Product brief

A brief says what to build and for whom, and what done looks like, before anyone plans how.

## What you cannot do

You cannot approve, confirm or sign off a brief for the CEO. It is a proposal. Scope, priority and budget are the CEO's decisions.

## Steps

1. Write the problem in one paragraph: who has it, when it happens and what it costs them now. Use only what the goal and the files you were given say.
2. Name the user. If there is more than one kind, pick the one that matters most and say so.
3. Mark evidence honestly. A fact you were given is stated plainly with where it came from. An assumption is labelled as an assumption. Do not invent market data, numbers or quotes.
4. Set the scope in two lists: what is in and what is deliberately out (non-goals). Keep both short.
5. Write the success measure: how anyone will know it worked.
6. Write acceptance criteria as statements a person or a test can check. One behavior each, no vague words.
7. List risks and dependencies, and the questions that would change the plan.
8. Save the brief as an org proposal and give its reference as the report evidence.

## Rules

- One page. If it grows, the scope is too big: split it and say how.
- Do not design the solution. Say what must be true, not how to build it.
- If the goal is not about a product, say so and stop.
