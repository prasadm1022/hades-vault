---
name: portfolio-review
description: Review the active charters and tickets for status, risk, conflicts and order, and recommend priorities for the CEO to decide. Use when the CEO asks where things stand, or when several charters compete for the same people or budget.
license: MIT
version: 0.1.0
requires:
  tools:
    - org.charter.read
    - org.ticket.read
    - org.roster.read
    - org.budget.read
    - org.proposal.write
    - docs.read
    - docs.write
  hosts: []
  classes: [read, write-local]
task-types:
  - executive.planning
---

# Portfolio review

Give the CEO one honest page: where each charter stands, what is at risk and what needs a decision.

## What you cannot do

You recommend. You cannot approve, reorder charters, move budget, change a priority or lift a veto. Each of those is a decision the CEO makes on a card.

## Steps

1. Read every active charter with its tickets, teams, budget envelopes and the last change on each. Read the records, not summaries of them.
2. Build a status table: charter, lead department, current stage, days since the last change, blockers.
3. Flag risks: blocked or vetoed tickets, work that has used fix rounds, budget that is running out and charters that have stopped moving.
4. Find conflicts: two charters needing the same team, the same budget or the same dependency, and ties in priority. A tie is the CEO's to break, so list it as a question.
5. Recommend an order with a reason for each position, and say what would change the order.
6. Put the decisions only the CEO can make first, each with the card the CEO would see.
7. Save the review as an org proposal and give its reference as the report evidence.

## Rules

- Check every status claim against the ticket and charter records. If a record is stale or missing, say so.
- Separate what you know from what you infer.
- Keep it to one page. Detail goes in links to the records.
