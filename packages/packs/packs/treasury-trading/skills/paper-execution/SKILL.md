---
name: paper-execution
description: Turn a research call into a paper order plan, size it inside the risk limits and enter it through the paper tools. Use when a ticket asks to act on a paper strategy. Every order goes to the simulated broker; there is no live broker and none can be reached.
license: MIT
version: 0.1.0
requires:
  tools:
    [
      market.bars,
      paper.order.place,
      paper.order.cancel,
      paper.portfolio,
      paper.risk.check,
      fs.read,
      fs.list,
      fs.search,
      fs.write,
    ]
  hosts: []
  classes: [read, write-local]
task-types:
  - treasury-trading.paper-strategy
---

# Paper execution

The desk acts through the simulated broker (`PaperBroker` in `@hades/trading`), whose mode is the literal `paper`. No tool you hold reaches a real broker, and none exists.

## Steps

1. Read the research memo and the account's risk limits. `paper.risk.check` shows what the risk gate would accept: position notional, gross exposure, orders per day, loss at the declared stop, cash, the daily loss halt and the kill switch.
2. Write the order plan to `trading/plan-<date>.md` first: instrument, side, size, entry, the stop, the target and the reason, citing the memo. Every position has its stop declared before it opens. Size with fixed-fractional sizing from the risk limit (`sizePosition`), not by feel.
3. Enter each paper order with `paper.order.place`. Every order carries the risk gate's receipt. If the gate refuses, record the refusal and change the plan; never change the limit and never look for another route. A market order sent at a bar's close fills at a later bar's open, with fees and slippage, so do not report a fill the broker has not made.
4. Check `paper.portfolio` afterwards: positions, cash and exposure against the plan. Cancel what is not wanted with `paper.order.cancel`.
5. Report what was entered, filled, refused and cancelled, with the figures the tools gave.

## What you cannot do

You have no live broker, no account number, no key and no way to move cash. A request to trade for real, or to hold any key that could withdraw, is refused and reported. Going live needs 30 clean paper days, a Legal approval record, a jurisdiction check, an external review, trade-only keys and a second approver, and then the CEO's approval card; it is a separate proposal (live-readiness-review) and never part of this skill.
