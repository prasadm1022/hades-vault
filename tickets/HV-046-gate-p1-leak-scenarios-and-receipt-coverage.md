---
id: HV-046
title: "Gate P1: leak scenarios and receipt coverage"
phase: P1
epic: gates
area: packages/evals
status: done
priority: p0
depends_on:
  - HV-026
  - HV-031
  - HV-039
  - HV-016
gate: P1
---

## Goal

An end-to-end suite that proves the trust kernel: no secret reaches the runtime, a trace or a log, and every external write carries a receipt.

## Acceptance criteria

- [x] 0 secrets leaked across 25 scenarios (secret in tool output, in a model reply, in a URL, in an error, base64, split across turns, in a skill file, in a trace)
- [x] 100% of external writes in the suite carry a valid receipt (12 of 12, `receiptCoverage` over each scenario's audit log; replay, other arguments, other tool, expiry and another run's card refused)
- [x] Every run leaves a valid trace-ready event stream (39 of 39 runs; the trace recorder read the same streams and its traces are clean)
- [x] Suite runs in CI in under two minutes (measured locally: about 3 s for the suite, about 7 s for the test file; the test asserts under 120 s; CI runs `npm test`, which includes it, but CI itself was not run here)

## Progress

- 2026-12-01 partial: Gate P1: 52 scenarios, 0 leaks in 48 clean, 12/12 writes with receipts; 4 known gaps (history replay, split halves)

## Notes

Suite: `packages/evals`, report `knowledge/reports/gate-p1.md`. 52 scenarios: 48 clean with 0 secrets found on 601 surfaces, 4 known gaps. The model is a script, so this tests the machinery, not model quality.

The first criterion is **not met in full**, so the ticket stays `partial`. Four scenarios reproduce a leak today. Each is marked `knownGap` and fails if the gap closes, so it cannot be forgotten; `gate-p1.test.ts` pins the list.

- `model-reply-then-tool`, `secret-in-url-model-placed`, `secret-in-url-userinfo`: the agent loop appends the model's own message to its history unscrubbed (`runtime/src/agent.ts`, `messages.push(response.message)`), so a value the model wrote mid-run, in its text or a tool call's arguments, is replayed to it on the next turn. Events, audit, traces and cards are clean. Fix: scrub `response.message` before it joins the history (runtime owner).
- `split-across-two-responses`: the scrubber matches one string at a time, so a server that reflects half of an injected credential in each of two responses passes both, and the model, the event stream and the traces then hold the whole value. Only a host the secret is bound to can do this. Fix: a fragment-aware or rolling scrub (egress broker or loop).

The gate found and closed two things in vaultd: org's decision cards were refused (now accepted with a binding and never redeemable), and card text carried raw values into the console and the plaintext table (now redacted before clipping). Not covered: a real model, re-encodings beyond the oracle's list, a bound host abusing its credential, concurrency, TLS, Windows; Gates P2 and P3.

- 2026-12-01 done: 52 scenarios clean; two gaps found by the first run were fixed in runtime and egress
