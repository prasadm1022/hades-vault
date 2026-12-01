# Internal adversarial review (interim)

Status: interim. One internal reviewer attacked vaultd and part of the runtime after commit `07b3853`.
This is **not** the external review (HV-108) and does not replace it. The reviewer edited nothing; it
wrote reproduction scripts against in-memory fakes. F1 to F5 were re-run by the orchestrator and
reproduced. Verdict at the time: **block** until F1 to F6 are fixed. The fix status is tracked below.

| Id  | Severity           | Invariant / threat         | Where                                                                | Finding                                                                                                                                                                                                                                          | Fix status |
| --- | ------------------ | -------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| F1  | high, reproduced   | Inv 2, Inv 5               | `vaultd/src/api/server.ts`, `api/local.ts`, `cli/src/vaultctl.ts`    | A caller of the runtime listener chooses its own `layers`, `taint`, `runId` and `employeeId` in `tokens/issue`. The only layer vaultd adds is a roots-only ceiling, so one call returned a token with `*` and all nine classes.                  | open       |
| F2  | high, reproduced   | Inv 5                      | `vaultd/src/taint.ts` with F1                                        | Taint is keyed by run id. A tainted run denied an irreversible call asked for a fresh token under a new run id and got `needs-approval` again, so taint was cleared without a human.                                                             | open       |
| F3  | high, reproduced   | Inv 3, Inv 4               | `vaultd/src/gateway.ts`                                              | A card is tied to a run only by `requestedBy === claims.sub`; with F1 a token minted with the victim's `sub` redeemed the victim's approved card. The card is bound to the exact arguments, so the effect is the approved action, by a stranger. | open       |
| F4  | high, reproduced   | Inv 4                      | `vaultd/src/approvals.ts`, `passphrase.ts`, `console/src/handler.ts` | With one shared passphrase, one human approves as `ceo` and again as `ceo2`; the second-approver control is ineffective.                                                                                                                         | open       |
| F5  | medium, reproduced | step-up brute force        | `vaultd/src/stepup.ts`, `daemon.ts`                                  | Lockout and rate limiting are per subject name, so 100 guesses over 100 names caused 0 lockouts; the daemon passes no store, so a restart clears any lockout.                                                                                    | open       |
| F6  | medium, reproduced | Inv 3                      | `runtime/src/tools/git.ts`, `vaultd/src/catalog.ts`                  | `fs.write` can edit `.git/config` to add a remote; `git push` then gets an automatic policy receipt bound only to the remote name and goes out from the host without the egress broker.                                                          | open       |
| F7  | low, from code     | grant drift (fails closed) | `org/src/departments.ts`, `org/src/roles.ts`, `vaultd/src/grants.ts` | `git.*` does not match a tool named `git`, and `github.pr.draft` does not match the catalog's `git.draft_pr`: the software department cannot use git or draft PRs at all.                                                                        | open       |
| F8  | low, unconfirmed   | Inv 2                      | `vaultd/src/grants.ts` `resolveGrant`                                | When two grants match one (tool, class), roots are unioned and the call cap takes the maximum, allowing a pairing neither grant allowed.                                                                                                         | open       |

## Claims in the code that did not hold

- `tokens.ts`: "an agent cannot edit its own policy": whoever holds the runtime socket supplies the layers (F1).
- `taint.ts`: "a fresh clean token cannot clear a tainted run": true only for the same run id (F2).
- `stepup.ts`: lockouts survive a restart: the daemon wires no store (F5).
- Threat model T10: a second approver is a control: not effective with one shared passphrase (F4).
- The git tool text says a push needs approval: it gets an automatic policy receipt and no card (F6).

## Held up

Token tampering (signature, kid, non-canonical encoding, header fields, kill-switch epoch); receipt
replay, changed arguments and expiry; decision cards cannot become receipts; the runtime listener has
no decide or reset routes, exact-path POST routing, Host and Origin checks, constant-time bearer
comparison; egress address classes, per-answer DNS checks, connection to the validated address,
redirect re-checks, header injection, https-only credentials; console Host, Origin, Fetch Metadata,
CSRF token, single-use launch key and CSP.

## Not yet reviewed

The vault package (scrubber bypasses and ReDoS, recovery key, blob and atomic-write behaviour; audit
truncation and checkpoints were only skimmed; AAD binds the row id but not a version, so rolling a
field back to an older value may be possible and is unconfirmed); the runtime path-check-then-open race,
`gh` arguments and MCP trust; skill scanner evasion, signing and quarantine; the CLI and adapters
(intake MCP server, teacher runner); org and learning (lesson and strategy-note promotion); egress
fragment redaction and concurrent redemption races.

## Residual risk that stays after the fixes

vaultd cannot tell a hijacked agent from the orchestrator when both run in one process and share the
runtime credential. The structural answer is the sandbox: tool code must not be able to reach vaultd's
sockets (container with no socket mount), and `exec` asks first when no sandbox exists. Until an
external review confirms the boundary, treat the runtime listener as trusted code only.
