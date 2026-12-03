# Internal adversarial review (interim)

Status: interim. One internal reviewer attacked vaultd and part of the runtime after commit `07b3853`.
This is **not** the external review (HV-108) and does not replace it. The reviewer edited nothing; it
wrote reproduction scripts against in-memory fakes. F1 to F5 were re-run by the orchestrator and
reproduced. Verdict at the time: **block** until F1 to F6 are fixed. All eight are now fixed, each with
a regression test (commits below). The review only covered vaultd and part of the runtime, so the
areas under "Not yet reviewed" still stand between this and an external review.

| Id  | Severity           | Invariant / threat         | Where                                                                | Finding                                                                                                                                                                                                                                          | Fix status                     |
| --- | ------------------ | -------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| F1  | high, reproduced   | Inv 2, Inv 5               | `vaultd/src/api/server.ts`, `api/local.ts`, `cli/src/vaultctl.ts`    | A caller of the runtime listener chooses its own `layers`, `taint`, `runId` and `employeeId` in `tokens/issue`. The only layer vaultd adds is a roots-only ceiling, so one call returned a token with `*` and all nine classes.                  | **fixed** `da2da2f`            |
| F2  | high, reproduced   | Inv 5                      | `vaultd/src/taint.ts` with F1                                        | Taint is keyed by run id. A tainted run denied an irreversible call asked for a fresh token under a new run id and got `needs-approval` again, so taint was cleared without a human.                                                             | **fixed** `da1f155`            |
| F3  | high, reproduced   | Inv 3, Inv 4               | `vaultd/src/gateway.ts`                                              | A card is tied to a run only by `requestedBy === claims.sub`; with F1 a token minted with the victim's `sub` redeemed the victim's approved card. The card is bound to the exact arguments, so the effect is the approved action, by a stranger. | **fixed** `1a81d68`            |
| F4  | high, reproduced   | Inv 4                      | `vaultd/src/approvals.ts`, `passphrase.ts`, `console/src/handler.ts` | With one shared passphrase, one human approves as `ceo` and again as `ceo2`; the second-approver control is ineffective.                                                                                                                         | **fixed** `dee60de`            |
| F5  | medium, reproduced | step-up brute force        | `vaultd/src/stepup.ts`, `daemon.ts`                                  | Lockout and rate limiting are per subject name, so 100 guesses over 100 names caused 0 lockouts; the daemon passes no store, so a restart clears any lockout.                                                                                    | **fixed** `3842896`            |
| F6  | medium, reproduced | Inv 3                      | `runtime/src/tools/git.ts`, `vaultd/src/catalog.ts`                  | `fs.write` can edit `.git/config` to add a remote; `git push` then gets an automatic policy receipt bound only to the remote name and goes out from the host without the egress broker.                                                          | **fixed** `df725b8`, `fdbf962` |
| F7  | low, from code     | grant drift (fails closed) | `org/src/departments.ts`, `org/src/roles.ts`, `vaultd/src/grants.ts` | `git.*` does not match a tool named `git`, and `github.pr.draft` does not match the catalog's `git.draft_pr`: the software department cannot use git or draft PRs at all.                                                                        | **fixed** `ce8dcb1`            |
| F8  | low, unconfirmed   | Inv 2                      | `vaultd/src/grants.ts` `resolveGrant`                                | When two grants match one (tool, class), roots are unioned and the call cap takes the maximum, allowing a pairing neither grant allowed.                                                                                                         | **fixed** `2357828`            |

## Second pass (F9 to F13)

A second reading of vaultd and the CLI wiring after the fixes above. These findings are from reading
the code, not from reproductions: treat them as unconfirmed until an external review has seen them.
F10, F11 and F12 are fixed with regression tests; F9 and F13 are **accepted residual risk** and
documented here and in the threat model rather than fixed.

| Id  | Severity                        | Invariant / threat           | Where                                                                   | Finding                                                                                                                                                                                                                                                                                     | Status                                             |
| --- | ------------------------------- | ---------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| F9  | medium, unconfirmed             | Inv 3, Inv 5 (identity)      | `vaultd/src/tokens.ts`, `api/server.ts` (issuer credential)             | Whoever holds the issuer secret chooses the run, ticket and employee ids of a token. A fresh ticket and employee id start with no taint history, and a fresh run id has no call counts. The F3 and F10 bindings and F2 taint tie work to those ids, so they are only as good as the issuer. | **accepted residual risk**                         |
| F10 | medium, unconfirmed             | Inv 3, Inv 4                 | `vaultd/src/approvals.ts`, `gateway.ts`                                 | A gateway card was bound to the run and the employee only. The issuer can mint another token for the same pair (a crash-resume, or a caller holding the issuer credential), and that token redeemed the approved card.                                                                      | **fixed** `2a53ba3`                                |
| F11 | low, unconfirmed (availability) | step-up brute force, DoS     | `vaultd/src/stepup.ts`                                                  | The passphrase lockout spans every caller and every name (F5), so wrong proofs from callers that hold no console session, under the owner's name, locked the owner's authenticated session out for the lockout period.                                                                      | **fixed in vaultd** `803b57f`; console wiring open |
| F12 | medium, unconfirmed             | Inv 2, T12 (file roots)      | `vaultd/src/api/local.ts`, `daemon.ts`, `run.ts`, `cli/src/vaultctl.ts` | With no operator `ceiling`, nothing in vaultd pinned file roots: a token's roots were whatever its caller asked for, and a caller that asked for none got every path the vaultd user can reach. The CLI passed a ceiling only when a workspace was given.                                   | **fixed** `9177ee5`                                |
| F13 | low, unconfirmed (fails closed) | Inv 4, T10 (second approver) | `vaultd/src/approvals.ts`, `passphrase.ts`                              | A second-approver card needs another person with another credential factor (F4). Nothing stores TOTP enrolments and the daemon wires only the shared vault passphrase, so such a card cannot be approved at all.                                                                            | **accepted residual risk** (fails closed)          |

## Fix notes

Each fix has a regression test that fails on the code before it. The PoCs in the review (`vd.mts`,
`gitpush.mts`) no longer reproduce F1 to F6.

- **F1** (`da2da2f`). vaultd owns a token ceiling applied to every `tokens/issue` on the runtime
  listener: the catalog's tools (or `tokenCeiling.tools`) and no reserved class unless the operator
  lists it in `allowReservedClasses`. A request with no layers is refused (it used to become the
  ceiling itself). `tokens/issue`, `tokens/revoke` and `tokens/kill-all` also need an issuer credential
  (`x-hades-issuer`), so code holding only `runOnlyEndpoint(ep)` can authorize, invoke and report but not
  mint. The CLI's ceiling drops the reserved classes too. Consequence: the demo, the CLI test helper and
  the eval rig now say explicitly which reserved classes they allow. Still open: tool code in the same
  process or as the same user can read the issuer secret; it must be sandboxed (ADR 0002).
- **F2** (`da1f155`). Taint is also kept per ticket (per employee when there is no ticket) as a history
  of entries; any token for tainted work is tainted, and a live token is tainted when its ticket is.
  Only the human clear-taint path lifts it, one run's entries at a time; cards show the history.
  Still open: runs already tainted by an earlier token must be cleared as well as the work.
- **F3** (`1a81d68`). Gateway cards bind the run and employee of the requesting token; redeem needs
  both. A related bug found on the way: the card record dropped its binding on every load.
- **F4** (`dee60de`). A second approval needs another person and another credential factor (per-approver
  TOTP, named by the secret, or a per-approver passphrase); the shared vault passphrase can be only one
  of the two. With only the vault passphrase wired, as the daemon is, such a card cannot be approved.
  Still open: nothing stores TOTP enrolments, so the CLI cannot approve second-approver cards yet.
- **F5** (`3842896`). The passphrase has a failure lockout and a rate limit across all subjects as well
  as per subject, and the daemon passes the vault's store so lockouts survive a restart (tested with a
  real restart). The owner is locked out too while someone guesses.
- **F6** (`df725b8`, `fdbf962`; swept into wip commits). The file tools refuse to write, edit or delete
  under `.git`. A push call carries the URL git resolves for the remote (`remoteUrl`), so the receipt
  binds it; vaultd checks its host against the grant's hosts (a network push needs hosts to be named)
  or a local path against the roots; the tool re-resolves before pushing and refuses a change; git runs
  with no global or system config and no HOME; `url.*.insteadOf` is refused. The call is completed in
  `gatewayName`, which runs before the gateway sees it: that is the only hook the loop offers, and an
  integration test through the loop pins it. Still open: a push needs an absolute `cwd`.
- **F7** (`ce8dcb1`). Ceilings, roles, pack roles and pack skills use `git` and `git.draft_pr`. A drift
  test (`packages/org/test/tool-names.test.ts`) ties every tool name to the catalog and the registered
  tools; families that are promised and not built (`docs`, `org`, `ledger`, ...) are listed there by
  name. The eval company gate still names the old tool and needs the same rename.
- **F8** (`2357828`). `resolveGrant` judges each matching grant on its own; the gateway and the egress
  broker run a call under one grant that allows where it goes and has room under its own cap, with that
  grant's constraints alone. The reviewer's `/a` cap 1 and `/b` cap 100 example is a test.

### Found by fuzzing (HV-109)

| Id  | Severity                  | Invariant / threat           | Where                   | Finding                                                                                                                                                                                                                                                                      | Status              |
| --- | ------------------------- | ---------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| F14 | low, reproduced (fuzzing) | Inv 8 (no secret in any log) | `vault/src/scrubber.ts` | Text shaped like a marker, `[REDACTED:` + lower-case letters, digits or hyphens + `]`, was an opaque barrier. A held value of that shape (a hex token, a UUID, a lower-case password), or the hex spelling of any held value, passed through unscrubbed when wrapped in one. | **fixed** `e888af1` |

Only markers with an id the scrubber writes are barriers now; regression tests in
`packages/vault/test/scrubber-lookalike.test.ts`. Reachable only by text from something that already holds
the value. Details, seeds and what the fuzzing did not cover: [fuzzing.md](fuzzing.md).

### Second-pass notes

- **F9** (accepted). The issuer credential (`x-hades-issuer`) is the line between "can run tools" and
  "can mint identity". vaultd cannot tell a legitimate orchestrator from tool code that has read the
  secret, so the answer is structural, as in ADR 0002: tool code runs where it cannot reach vaultd's
  sockets or read the issuer secret (a container with no socket mount, a separate user), and `exec`
  asks first where there is no sandbox. Nothing in vaultd fixes this and the review does not claim it.
  What F10 changes: a card is bound to one token, so the identity a stand-in token needs is not only
  chosen ids but a card of its own, which a person must approve again.
- **F10** (`2a53ba3`). A gateway card records the run, the employee and the `jti` of the token that
  asked (vaultd generates the `jti`). `redeem` and `findLiveForCall` need all three; a card stored
  without a token id (older records, decision cards) is never redeemable. The gateway denies a pending
  card that another token of the run asked for instead of sending the caller to wait on it, and a
  re-minted token that asks for the same call gets a new card. Consequence for crash-resume and for a
  token that expires while a card is pending: the run asks again and the person approves again; the
  old card expires to deny. Regression tests: `test/card-binding.test.ts` (fail with the token check
  removed).
- **F11** (`803b57f`, small version). A step-up proof may carry `session`, the label of the console
  session it came from (set by the console process, a bad label makes the proof invalid). Failures are
  counted per session first, then against one limit that spans sessions; callers that name no session
  keep today's per-name and global limits and have a global limit of their own, and they are stopped
  too while the sessions' limit is tripped. So wrong proofs from callers with no session cannot lock a
  session out, and a rotation of session labels still meets the global limit. Per-session state is in
  memory only (the limits that span callers persist, F5). Still open: `packages/console` does not pass
  `session` yet, so every proof is anonymous and the behaviour is F5's. The console should send a hash
  of its session id (never the cookie value) in the proof built in `decideCard`, the kill reset and the
  taint clear.
- **F12** (`9177ee5`). `createRuntimeApi`, `startVaultd` and `runVaultd` refuse to start unless the
  operator `ceiling` sets `roots` on every grant (an empty list means no file access and is allowed;
  the filesystem root `/` or a drive root, a relative root and a missing ceiling are refused). The
  only way round it is `unsafeAllowUnrootedCeiling`, named for tests. `runVaultd` checks before it
  spends the passphrase on a key derivation. `vaultd/src/main.ts` takes `--workspace <dir>` (repeatable)
  or `--no-workspace`. The CLI's `vault start` passes a ceiling always, with no roots when no workspace
  is set, which is what it already told the user.
- **F13** (accepted). Fails closed, as intended by F4. The control is usable only where an operator
  wires per-approver secrets; the CLI cannot enrol approvers yet. Until then, a card class that needs
  a second approver is a card nobody can approve: the operator should not list a class in
  `secondApproverFor` without enrolling a second person.

## Claims in the code that did not hold

These were true of the code under review; each is now fixed (see above) except where noted.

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

HV-109 fuzzing has since run over parts of this list: the scrubber (ReDoS, idempotence, the exact-match
guarantee; one bypass found, F14), the path guard against random paths and a symlink workspace (no escape
found; the swap race is not covered), skill codec and scanner evasion by noise, and vaultd's request
parsing, tokens, narrowing, receipts and egress (nothing found). Fuzzing is not review: every area above
still needs a person. See [fuzzing.md](fuzzing.md).

## Residual risk that stays after the fixes

vaultd cannot tell a hijacked agent from the orchestrator when both run in one process and share the
runtime credential. The structural answer is the sandbox: tool code must not be able to reach vaultd's
sockets (container with no socket mount), and `exec` asks first when no sandbox exists. Until an
external review confirms the boundary, treat the runtime listener as trusted code only.
