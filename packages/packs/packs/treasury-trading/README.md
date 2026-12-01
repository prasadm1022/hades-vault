# Treasury and Trading pack (paper only)

A research desk, a paper execution desk with a risk officer, a quant cell and a treasury cash view,
as two roles: `trader` and `risk-analyst` (the Treasury roster in `@hades/org` is `project-manager`,
`trader`, `risk-analyst`). **Nothing here routes a live order** (security invariant 9). Not financial
advice; pre-release, no external review. Scripted tests show the machinery runs and say nothing
about whether any strategy works.

| Part   | What                                                                                                                                                                                   |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Roles  | `trader` (research desk, execution desk, quant cell, cash view), `risk-analyst` (the risk officer)                                                                                     |
| SOPs   | `paper-trading-desk` (department default, `.paper-strategy`), `quant-backtest` (`.backtest`), `treasury-cash-report` (`.treasury-report`), `live-readiness-review` (`.live-readiness`) |
| Skills | `research-desk`, `paper-execution`, `risk-desk-review`, `quant-cell`, `treasury-cash-view`, `trade-lessons`, `live-readiness-review`                                                   |

## The flow: analyst, debate, risk desk

`paper-trading-desk` runs the loop with the trading seats in the stages.

| Stage  | Who            | What                                                                                                         |
| ------ | -------------- | ------------------------------------------------------------------------------------------------------------ |
| plan   | `trader`       | Analyst notes, each claim cited; then the debate, a bull and a bear case answering each other; then the call |
| build  | `trader`       | The order plan as a file, then paper orders through the paper tools; the risk gate decides                   |
| verify | `risk-analyst` | Risk limits, reconciliation and the scorecard; a breach fails back to the build                              |
| review | `risk-analyst` | Debate was argued from evidence, no look-ahead, costs in, no tool outside the paper tools                    |
| retro  | lead           | Lessons only from settled trades                                                                             |

The debate is two sections of one memo by one seat, because the roster has one trading role. The
risk officer, a different employee, is the independent check at both verify and review: the Treasury
roster has no separate reviewer, so a stage role of `reviewer` would be refused by the loader, and
the engine never lets the builder review their own work. A second trader seat would make the debate
stronger and needs HR to hire two of the same role, which the team former does not do.

## Every order tool is paper, and no tool holds a key

- The Treasury ceiling is `paper.*` (read, write-local), `market.*` (read) and `fs.*`, and lists **no
  reserved class**: the comment in `departments.ts` says no trading, money or credential class can
  reach these hands. The only order tools are `paper.order.place` and `paper.order.cancel`, held by
  `trader` alone, and both act on the simulated book (`PaperBroker`, whose mode is the literal
  `paper`).
- A tool that sent a real order would be class `trading`, a reserved class: it would always need a
  human-approved card and a receipt (invariant 4). No role or skill names one, and the loader
  refuses it for this department with that class or with any other (`test/treasury-trading.test.ts`).
  The ticket says "every order tool is class `trading`"; under the unchanged ceiling the paper order
  tools are class `write-local` and the `trading` class is out of reach, which is the stricter reading.
- No role or skill holds the `credential` class, a key, a wallet, a withdraw or a transfer tool, and
  the loader refuses tool names that say secret, token, credential or keystore. If a live broker is
  ever added (HV-116 is blocked, and needs a new ADR), keys are vault handles able to trade and unable
  to withdraw, injected at the last network hop; the `trade-only-keys` gate asks for that.

## Lessons unlock after settlement

A closed trade has `settledAt`. `trade-lessons` and the retro stages say: lessons only from settled
trades, the unlock time is the latest `settledAt` (`lessonUnlocksAt`), and an open trade yields a
note to revisit, not a lesson. The learning plane enforces the lock for every `treasury-trading`
task type (`LessonBook`); a test runs a lesson from each of this pack's task types through the real
book and shows it is unusable before its unlock time and usable after.

## Treasury cash view

`treasury-cash-view` reads the close pack and payment drafts that Finance saved (Treasury has no
ledger tool), shows cash by currency, obligations, runway and concentration, and shows the paper
portfolio apart, labelled PAPER. It moves no cash.

## Going live is a proposal, not a switch

`live-readiness-review` assembles the six live gates (`clean-paper-days`, `compliance-signoff`,
`jurisdiction-check`, `external-review`, `trade-only-keys`, `second-approver`) from
`evaluateLiveGates`. Its review and deliver stages require a `citation` of the Legal approval
record, `legal-approval:<id>`, so it cannot get past review without one (see the Legal pack).
Nothing here changes a mode.

## Tools the pack assumes

`market.bars`, `market.quality`, `paper.portfolio`, `paper.scorecard`, `paper.risk.check`,
`paper.reconcile`, `paper.clock`, `paper.live-gates` (read); `paper.replay` (read, write-local);
`paper.order.place`, `paper.order.cancel` (write-local); `fs.*` as listed in the role files. None
exists in the runtime yet; `@hades/trading` is the engine they would call. An absent tool is
unavailable, never a wider grant.

## Real and simulated

Real: the data, the loader checks, SOPs through the real SOP engine, the real `LessonBook` and the
`@hades/trading` settlement helpers and live-gate ids in the tests. Simulated or absent: the tools,
any model, market data, and fills (modelled, with slippage and fees as assumptions).

## Known gaps

- **No Kronos or other forecaster is integrated.** The quant cell treats any forecast as a signal to
  score. The ticket's reuse notes named TradingAgents (the analyst, debate and risk-desk shape was
  taken from its description, no code or text) and Kronos (not used).
- **One role per seat group.** Research, execution and quant are skills of `trader`.
- **No scheduler** for the paper clock or the nightly runs.
- **Treasury has no ledger or bank tool**, so the cash view depends on files Finance saved.
- **The built-in verify gate is a test run.** The loader counts `paper` tools as able to produce one
  (`src/evidence.ts`), because replays, reconciliation and risk checks are deterministic checks.

## Decisions

- **The risk officer cannot trade.** The two roles have disjoint order tools, so the checker cannot
  be the actor.
- **Both review and deliver need the Legal citation** in the live-readiness SOP, so a proposal
  without the record stops before delivery.
