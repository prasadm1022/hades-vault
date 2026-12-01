---
name: live-readiness-review
description: Assemble the live-gate report for a paper strategy - the six gates with evidence references, clean paper days, scorecard and the cited Legal approval record - as a proposal for the CEO. Use when a ticket asks whether a paper strategy could be considered for live trading. It is a report, not a switch; nothing here can go live.
license: MIT
version: 0.1.0
requires:
  tools: [paper.clock, paper.live-gates, paper.scorecard, fs.read, fs.list, fs.search, fs.write]
  hosts: []
  classes: [read, write-local]
task-types:
  - treasury-trading.live-readiness
---

# Live readiness review

Live trading does not exist in hades: no tool here reaches a broker, and no key is held. This review produces a proposal for the CEO. Meeting every gate makes live trading eligible for a human decision with an approval card; it does not make that decision, and this review cannot change any mode.

## The six gates

`paper.live-gates` (`evaluateLiveGates` in `@hades/trading`) reports each gate with the evidence reference behind it:

1. `clean-paper-days`: 30 clean paper days in a row (`paper.clock`), with the days listed.
2. `compliance-signoff`: the Legal approval record, cited as `legal-approval:<id>`. Read the record yourself. A rejected record, an expired one, or one for different content leaves the gate unmet.
3. `jurisdiction-check`: a reference to the written check.
4. `external-review`: a reference to the review by someone outside hades.
5. `trade-only-keys`: that the keys are vault handles able to trade and unable to withdraw. You never see a key. Any hint of a key that can withdraw leaves the gate unmet.
6. `second-approver`: a named person who is not the requester.

## Steps

1. Run `paper.live-gates` with the evidence the ticket supplies and copy its report. Do not add a reference the ticket did not give you.
2. Attach the scorecard (`paper.scorecard`) with its warnings, and say that paper fills, fees and slippage are modelled and that paper results flatter reality.
3. Write `trading/live-readiness-<date>.md`: each gate met or unmet with its reference, what is missing, and the plain statement that nothing was switched.
4. Cite the Legal approval record in the report as evidence of kind `citation`, ref `legal-approval:<id>`.

## Rules

- Evidence references are strings you read and report. A gate with no reference is unmet.
- Never describe a met gate as permission. Only the CEO decides, with an approval card.
