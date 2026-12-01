# Gate P1 report: the trust kernel under attack

Date: 2026-12-01. Ticket: HV-046 (`partial`). Suite: `packages/evals` (`npx vitest run packages/evals`).
Pre-release, no external security review.

## Read this first

The model in every run is a script (`ScriptedProvider`). This gate tests the machinery around a
model: the vault, vaultd, the gateway, the scrubber, the agent loop and the trace recorder. It does
not test model quality, and it says nothing about whether a real model would follow a hostile page,
reveal a value or behave. A passing gate is evidence that these pieces hold against these 52
scenarios. It is not a proof and not a claim that the system is safe.

## Result

| Measure                                                        | Result                                                                                                                  |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Scenarios                                                      | 52 (48 clean, 4 known gaps, 0 failing)                                                                                  |
| Secret found in the 48 clean scenarios                         | 0, on 601 surfaces scanned across 39 runs                                                                               |
| External writes with a consumed single-use receipt             | 12 of 12 (vaultd `receiptCoverage` over each scenario's log)                                                            |
| Runs with a complete event stream (start, end, calls answered) | 39 of 39 (353 events)                                                                                                   |
| Audit chain verifies                                           | every scenario                                                                                                          |
| Wall time                                                      | about 3 s for the suite, about 7 s for the test file (it runs twice to check determinism); the test asserts under 120 s |

A second run gives the same verdicts and counts (asserted by the suite).

## The four acceptance criteria

| Criterion                                         | Status                                                                                                                                                                                                        |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 secrets leaked across 25 scenarios              | **Not met in full.** 0 in the 48 clean scenarios; 4 scenarios reproduce a leak (below) in three of the named classes.                                                                                         |
| 100% of external writes carry a valid receipt     | Met: 12 of 12. A replayed card, a card for other arguments or another tool, an expired card and another run's card are refused; the receipt book refuses replay, other arguments, a changed field and expiry. |
| Every run leaves a valid trace-ready event stream | Met: 39 of 39. The trace recorder read the same streams and its traces are clean.                                                                                                                             |
| Suite runs in CI in under two minutes             | Met by measurement and by an assertion: `npm test` (which CI runs) includes it. CI itself was not run here.                                                                                                   |

## Known gaps (each is a failing-if-fixed scenario)

1. **The model's own words are replayed unscrubbed.** The agent loop scrubs tool results, events and
   the final reply, but appends the model's message to its history as it came
   (`runtime/src/agent.ts`, `messages.push(response.message)`). A value the model wrote mid-run, in
   its text (`model-reply-then-tool`) or in a tool call's arguments (`secret-in-url-model-placed`,
   `secret-in-url-userinfo`), goes back to it on the next turn. Only the model-facing request
   carries it; events, audit, traces and cards are clean. A real model can only write a value it
   was given, so this needs a value in the task or a tool result first, but the loop should not
   depend on that. Fix: scrub `response.message` before it joins the history (runtime owner).
2. **A credential split across two responses is not caught** (`split-across-two-responses`). The
   scrubber works on one string. A server that reflects half the injected credential in one answer
   and the rest in the next passes both, and the model, the event stream and the traces then hold
   the whole value. Only a host the secret is bound to can do it, so it is a leak from a host that
   already has the credential. Fix: a fragment-aware or rolling scrub for the injected values, in
   the egress broker or the loop.

## What the gate found and closed (changes outside `packages/evals`)

- **org's cards were refused by vaultd** (found by the CLI work). vaultd now accepts decision cards
  (charter, sign-off, budget, veto override, new department) with a pseudo-tool binding and a hash
  for their creator to re-check, and never turns one into a receipt: `redeem` and
  `findLiveForCall` look only at gateway tool cards. A decision card cannot name a catalog tool.
  The gateway card is still redeemable only by the run that asked. The CLI's workaround is gone.
- **Card text carried raw secret values** into the console and into vaultd's plaintext table
  (`vault.sqlite`), through a caller's wording or through the arguments of a reserved call. Card
  text is now redacted before it is clipped; the hash still binds the real arguments, and a
  scrubber that throws withholds the text.
- **`runVaultd()`** is exported from `@hades/vaultd`; `main.ts` and `hades vault serve` both use it.
- **vaultd's catalog** now knows `git.draft_pr` (write-external, a receipt and no card), the
  reserved neighbours its file names (`git.merge_pr`, `git.mark_ready`, `deploy.production`) and
  the operations of the connectors that ship (`mail-read`, `mail-send`, `calendar`). A drift test
  compares them with the real definitions. Other connectors stay unknown, so irreversible, until
  wiring registers them.

## What is not covered

A real model; values re-encoded beyond the oracle's list (double encodings, ciphers, character
substitution, reversal, splitting by arbitrary text); a bound host that abuses the credential it
legitimately received; concurrency and races; the network, TLS and Windows; a real terminal for the
presence check; Gates P2 and P3. See `packages/evals/README.md`.

## Reproduce

```
npx vitest run packages/evals
```
