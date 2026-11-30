# @hades/trading

Deterministic **paper** trading: a simulated broker with a risk gate, a replay simulator with
strict point-in-time data, a scorecard, and a clean-days counter with a live-trading checklist.

**Nothing here routes a live order.** The broker's mode is the literal type `"paper"`, there is no
live broker, no network code and no credential anywhere in the package, and the live-gate
checklist only reports. Trading is a reserved action class: any real money movement needs a
human-approved card in the vault console, and this package contains no way to ask for one.

Status: pre-release, no external review. Not financial advice. Gate suites and the tests here run
on scripted data, so they test the machinery and say nothing about the quality of any strategy or
model.

Tickets: HV-091 (engine), HV-092 (scorecard), HV-093 (replay and market data), HV-105 (paper
clock and live gates).

## How the pieces fit

```
CSV text --> CsvMarketData --> replay(strategy) --> ReplayResult
                                   |                  |-- closedTrades (with settledAt) --> scorecard, learning plane
                                   |                  |-- equity points ------------------> scorecard
                                   |                  `-- books, quality, events --------> daysFromReplay --> PaperClock
PaperBroker (risk gate, fills, portfolio)                                                          |
                                                                       evaluateLiveGates <---------'  + human evidence
```

## Public API

```ts
import {
  replay,
  CsvMarketData,
  buildScorecard,
  PaperClock,
  daysFromReplay,
  evaluateLiveGates,
} from "@hades/trading";

const data = new CsvMarketData([{ instrument, csv: csvText, interval: "1d" }]); // text in: no file access here
const run = await replay({ broker: brokerConfig, data, strategy }); // rejects with ReplayError if invalid
const card = buildScorecard({
  currency,
  currencyScale,
  initialEquity: run.initialEquity,
  trades: run.closedTrades,
  equity: run.equity,
  signals,
});
const clock = new PaperClock();
clock.recordAll(daysFromReplay(run));
const report = evaluateLiveGates({ asOf, paperDays: clock.records(), evidence }); // a report, not a switch
```

| Area               | Exports                                                                                                                                                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Engine (HV-091)    | `PaperBroker`, `Broker`, `PaperBrokerConfig`, `RiskGate`, `parseRiskLimits`, `intersectLimits`, `sizePosition`, `matchOrder`, `Portfolio`, `reconcile`, `ManualClock`, `Rng` |
| Exact numbers      | `parseDecimal`, `toUnits`, `formatUnits`, `divRound`, `parseBps`, `isqrt`, `ratioString`, `stableJson`, `digest`                                                             |
| Settlement         | `ClosedTrade.settledAt`, `isSettled`, `settledTrades`, `lessonUnlocksAt`                                                                                                     |
| Scorecard (HV-092) | `buildScorecard`, `renderScorecardMarkdown`, `renderScorecardJson`, `ProbabilisticSignal`                                                                                    |
| Data (HV-093)      | `MarketData`, `CsvMarketData`, `PointInTimeData`, `DataQuality`, `MarketDataError`, `LookAheadError`                                                                         |
| Replay (HV-093)    | `replay`, `Strategy`, `StrategyContext`, `Intent`, `ReplayResult`, `ReplayError`                                                                                             |
| Clock (HV-105)     | `PaperClock`, `cleanDayFailures`, `verifyPaperDay`, `observeBrokerDay`, `daysFromReplay`, `CLEAN_DAY_DEFINITION`                                                             |
| Gates (HV-105)     | `evaluateLiveGates`, `renderLiveGateMarkdown`, `renderLiveGateJson`, `LIVE_GATE_IDS`, `MIN_CLEAN_DAYS`                                                                       |

## Engine (HV-091)

Orders pass a risk gate (position notional, gross exposure, orders per day, loss at the declared
stop, cash, a daily loss halt, a kill switch) and sit in a book with a gate receipt. Bars are fed
in with `processBars`. A market order submitted at a bar's close can only fill at a later bar's
open, with slippage and fees from the cost model; stops fill at the open when the bar gaps through
them; partial fills are capped by a share of each bar's volume. Everything is bigint: prices and
quantities in the instrument's scales, money in minor units. The same config, seed and bars give
the same `stateDigest()`.

`ClosedTrade.settledAt` is the time a trade's outcome counts as final: the close plus
`settlementLagHours` (24 by default). A trading lesson drawn from the trade may not unlock before
it (`Lesson.unlocksAt` in `@hades/schemas`); `lessonUnlocksAt(trades)` gives the time for a lesson
that depends on several trades, and `settledTrades(trades, asOf)` filters to what is final.

## Scorecard (HV-092)

`buildScorecard` computes, from closed trades, marked equity and optional probabilistic signals:
hit rate, expected value per trade, average win and loss, payoff ratio, profit factor, maximum
drawdown (in money and as a fraction of peak), daily Sharpe (and annualised by sqrt 252, risk-free
zero), cost-adjusted return (frictionless P&L, fees, slippage, net, cost drag), and for signals the
Brier score, base-rate reference, skill score, expected calibration error and calibration bins.

All statistics are bigint fixed point with an integer square root. Output is a plain object whose
money is minor-unit strings; `renderScorecardJson` has sorted keys and `renderScorecardMarkdown`
has no timestamps, so the same inputs give the same bytes. The tests check every metric against
figures worked out by hand (for example returns of +1%, +2%, +3% give a daily Sharpe of exactly 2).
Warnings say when a number is an anecdote (fewer than 30 trades or 100 signals), when a ratio is
undefined, and when drawdown comes from closed trades only.

## Market data and replay (HV-093)

`CsvMarketData` reads CSV text (`timestamp,open,high,low,close,volume`, any column order) and
refuses bad numbers, prices off the tick grid, duplicate bars, bars out of order and bars off the
interval grid, listing every problem found. Missing bars are reported as gaps (`quality()`);
weekends are not gaps for daily bars and holidays can be listed. The replay refuses data with gaps
unless `allowDataGaps` is set.

**Point in time, by construction.** The replayer sets the clock to a close, gives the broker the
bars that closed then, and shows the strategy a `PointInTimeData` fixed at that moment. The
strategy gets no provider, timeline or broker; the view hides them in private fields; bars and lists
are frozen; and `barsUntil` with a later time throws `LookAheadError`. The replayer also records
the violation itself, so a strategy that catches the error still fails the run. A failed run is a
`ReplayError` with a code and the step; there is no partial result to score. Orders can only match
later bars. `test/replay.test.ts` runs cheating strategies (asking for the future, swallowing the
refusal, rewriting history, reaching for hidden members) and checks each fails. Disabling the guard
makes those tests fail.

A strategy returns intents (an order request exactly as the broker takes it, or a cancel). It may be
async, so a rule, a script or a model sidecar all fit. Its output is untrusted and validated; the
broker validates each order again and the risk gate decides.

## Paper clock and live gates (HV-105)

`CLEAN_DAY_DEFINITION` says it in one place; `test/paperclock.test.ts` pins each rule. A session
day is clean when the engine processed data that day, no order reached the book without a
risk-gate receipt, no expected bar was missing, the kill switch did not fire, and the books
reconciled against the fills. The daily loss halt and rejected orders are limits working and do not
spoil a day. `PaperClock` records days once, in order, and each record can be re-checked from its
own facts (`verifyPaperDay`), so a flag typed over a bad day is caught.

`evaluateLiveGates` reports six gates, each with evidence references: 30 clean paper days,
compliance sign-off, jurisdiction check, external review, trade-only keys declared (vault handles
only) and a named second approver who is not the requester. It returns a deep-frozen value with no
functions in it. No function in the package changes a mode or state, and a test fails if one is
exported with a live-switch name. Meeting every gate makes live trading eligible for a human
decision with an approval card; it does not make that decision.

## What is real and what is simulated

Real and tested: the exact arithmetic, the risk gate, the fill model as specified, point-in-time
replay over supplied bars, the scorecard maths, the clean-day rules and the gate report.

Simulated or absent:

- **Fills are modelled.** Slippage, fees, queue position and market impact are assumptions. Margin,
  borrow, locate costs, dividends, splits and other corporate actions are not modelled. Short selling
  is off unless configured. One currency per account.
- **Settlement is a fixed lag**, not an exchange calendar.
- **Bar resolution only.** What happened inside a bar (which of stop and target came first) is
  decided by the fill model's rules, not by data.
- **Data is whatever CSV the caller supplies.** If it was adjusted or restated after the fact the
  look-ahead is in the data, not the engine. A licensed point-in-time feed is a separate blocked
  ticket. Timestamps are UTC; sessions are weekdays or always, plus a holiday list.
- **In-process strategies are trusted code.** The replay controls everything it hands a strategy,
  but JavaScript has no sandbox: a strategy that was given the raw data some other way (a closure,
  an import) can read the future and nothing here can see it. Model sidecars should run out of
  process and receive only what comes from the context.
- **No persistence, no live feed, no scheduler.** The caller feeds days to the clock.
- **Attestations are not authenticated here.** Names and references are strings; the vault console
  is where a person approves. "Independent" is self-declared.

## Known gaps

- A feed that simply stops (an outage at the end of the data) is not a gap: gap detection looks
  between the first and last bar. The operator must record the day.
- A bypass or a reconciliation failure inside a replay is charged to every day of that run, not to
  the day it happened (the replay reports only run totals). `observeBrokerDay` is per day for a
  live paper broker.
- Attestations have no expiry. A sign-off from a year ago counts.
- Calibration needs outcomes resolved by the caller; nothing links a signal to the trade it opened.
- Sharpe, drawdown and hit rate carry no confidence intervals.

## Decisions

- **Hit rate** is wins over all closed trades; a breakeven trade counts in the denominator.
- **Drawdown and Sharpe use marked equity** when given, and fall back to closed trades with a
  warning. Daily returns use the last equity point of each day, the first day against starting
  equity, sample standard deviation, risk-free zero.
- **No floats.** Statistics are fixed point with 18 decimals; rounding is half away from zero.
- **A look-ahead fails the run**, not a step: a run that broke the rule is not scored.
- **A replay refuses data with gaps** unless told otherwise, because a missing bar is one the
  broker and strategy never saw.
- **30 clean days means 30 in a row.** The ticket does not say; the stricter reading is the safer
  one for a gate. The number can be raised and never lowered below 30.
- **Evidence references are strings that are never fetched or followed.** Bad evidence leaves its
  gates unmet and says why; it never throws and never passes.
- **`allMet`, not `ready`.** The report has no field that reads as permission.
- **Position sizing was written from scratch** (fixed-fractional is a standard rule). No code was
  copied or adapted from the project named in HV-091, so there is no `ORIGIN.json`; `sizing.ts`
  carries the repository's MIT header and a provenance statement, checked by `sizing.test.ts`. The
  scorecard was likewise written without adapting the project named in HV-092.
- **`reconcile` also flags a position that no fill explains**, which it used to skip.

## Running the tests

```
npm run typecheck -- trading
npx vitest run packages/trading
npx eslint packages/trading && npx prettier --check packages/trading
```

No network, no wall clock and no real sleeps. Golden files in `test/golden` are reviewed text; if a
change moves them, read the diff before accepting it.
