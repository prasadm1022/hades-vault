# ADR 0006: Paper-only trading

- Status: accepted
- Date: 2026-11-29

## Context

The plan includes a Treasury and Trading department and accepts that earning returns is not assured: the paper desk may never show an edge worth taking live. Moving to live orders needs 30 clean paper days, a compliance and jurisdiction review, an external security review, trade-only keys and a named second approver. This repository can provide none of those. A bug that routes a live order loses real money.

## Decision

Nothing in this repository routes a live order. This is security invariant 9.

- The trading engine simulates orders, fills with fees and slippage, positions and profit and loss. It replays historical bars with no look-ahead, applies a risk gate (position sizing, exposure, daily loss limit) and scores forward tests.
- There is no broker adapter. Broker connectors need real sandbox accounts and are blocked (HV-098). No code path talks to a broker (HV-091).
- Paper order tools only simulate, so they are class `write-local` and need no card. The reserved class `trading` is kept for a live order tool, which does not exist in this repository; it would need a human-approved card and a receipt for every order. No tool can hold withdraw-capable credentials (HV-095).
- The paper clock counts clean days and the live-gate checklist reports which gates are met. It changes nothing (HV-105).
- Live trading (HV-116) is blocked on external work and is not part of v0.1.

Changing this needs a new ADR that supersedes this one, a passed live-gate checklist, an external security review and limits signed by the user.

## Consequences

- The department produces research and paper results only. A real-money result cannot come from this repository.
- Paper results flatter reality: they miss slippage, latency and market impact, and historical data can mislead. Scorecards should say so.
- A licensed point-in-time data feed is a separate blocked ticket (HV-094), so v0.1 trades on replayed files.
- The trading department may never graduate past preparation work, because trading task types graduate preparation only.
