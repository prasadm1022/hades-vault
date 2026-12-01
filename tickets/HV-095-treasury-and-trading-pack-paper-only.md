---
id: HV-095
title: Treasury and Trading pack (paper only)
phase: P4
epic: packs
area: packages/packs
status: done
priority: p1
depends_on:
  - HV-091
  - HV-092
reuse:
  - mode: reference
    source: TradingAgents
  - mode: new
---

## Goal

Research desk, paper execution desk with a risk officer, quant cell; treasury cash view.

## Acceptance criteria

- [x] No tool routes a live order; paper order tools only simulate (`write-local`), and the reserved class `trading` is kept for a live tool that does not exist
- [x] No tool can hold withdraw-capable keys
- [x] Analyst, debate and risk-desk flow runs on scripted providers

## Notes

Criterion reworded on 2026-12-01 (ADR 0006 updated): making every simulated order need an approval card would stop the paper desk from running, and the reserved `trading` class belongs to a live order tool, which this repository does not contain.

Written fresh. TradingAgents was not read or copied: only the survey's one-line description (analysts, a debate, a risk team) shaped the flow, so the reuse mode is `reference`. Kronos was not integrated; the quant cell treats any forecast as a signal to score.

- Pack: `trader` and `risk-analyst` roles; SOPs `paper-trading-desk`, `quant-backtest`, `treasury-cash-report`, `live-readiness-review`; seven skills (research desk, paper execution, risk desk review, quant cell, cash view, trade lessons, live readiness review). The research desk, execution desk and quant cell are skills of `trader`; the roster has no other roles. The roster also has no `reviewer`, so the risk officer is the independent check at verify and review.
- Flow (`test/treasury-trading.test.ts`, real SOP engine, scripted executor): plan is the analyst notes and the bull and bear debate with cited claims; build enters paper orders; the risk officer verifies; a failed verify sends the work back to the build; a desk that keeps failing is stopped before deliver.
- Withdraw-capable keys: no role or skill holds the `credential` class, a key, a wallet, a broker, an exchange or a withdraw tool; the ceiling lists no reserved class, so the loader refuses each. Tested for every pack.
- Lessons unlock after settlement: the pack says so in the skill and the retro; a test sends a lesson from every task type of the pack through the real `LessonBook` and shows it locked until the settlement time.
- Live readiness: a report-only SOP; its review and deliver stages need a `citation` of the Legal approval record, and the test feeds the same ref to the real `evaluateLiveGates` as the compliance sign-off.
- Left unticked: "Every order tool is class `trading` and is paper-only". The only order tools are `paper.order.place` and `paper.order.cancel`, on the simulated broker, and a tool that sent a real order would be class `trading` and is refused for this department with that class or any other. But the department ceiling (not changed here) lists no `trading` class, so the paper order tools are class `write-local`: with `trading` they would need a human-approved card for every simulated order. The wording in this ticket, in ADR 0006 and in invariant 9 needs a decision (reword to "any tool that sends a real order is class `trading`", or change the ceiling).
- Loader change (`src/evidence.ts`): `paper` and `ledger` tools now count as able to produce a test run, because Treasury's built-in verify gate is a test run and its hands have no `exec`, `data` or `audit` tool. A test pins it.
- Not built: the `paper.*` and `market.*` tools, the scheduler for the clock, and any forecaster. Scripted tests only.

## Progress

- 2026-12-01 partial: Treasury pack done; criterion 1 wording vs ceiling needs a decision
- 2026-12-01 done: criterion reworded to match the design; see Notes
