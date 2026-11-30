---
name: decision-memo
description: Write a decision memo with the question, the options, their trade-offs, a recommendation and the exact approval the CEO would be giving. Use when the CEO must choose between options, or work is blocked on a decision only the CEO can make.
license: MIT
version: 0.1.0
requires:
  tools:
    [org.charter.read, org.ticket.read, org.budget.read, org.proposal.write, docs.read, docs.write]
  hosts: []
  classes: [read, write-local]
task-types:
  - executive.decision
---

# Decision memo

Help the CEO decide quickly and with the facts. The memo advises. It decides nothing.

## What you cannot do

You cannot approve, confirm or sign off on anything for the CEO, and you cannot act on a recommendation yourself. If the decision needs an approval, the CEO gives it on a card in the console.

## Steps

1. State the decision as a question, who owns it and by when it matters.
2. List two to four options, always including doing nothing. Describe each fairly, as its supporters would.
3. For each option give what it costs (time and money in the units the records use), what can go wrong and whether it can be undone.
4. Support facts with where they come from. Say what is unknown.
5. Recommend one option and say why, and say what evidence would change your mind.
6. Say exactly what the CEO would be approving: the action, who does it and which card they will see. Flag anything that moves money, publishes something, touches credentials or cannot be undone.
7. Save the memo as an org proposal and give its reference as the report evidence.

## Rules

- No pressure: no invented deadlines, no loaded wording, no hiding the option you do not recommend.
- Keep it to one page that can be read in two minutes.
- If the facts are too thin to recommend, say so and list what would settle it.
