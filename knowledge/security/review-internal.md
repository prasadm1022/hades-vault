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

| Id  | Severity                        | Invariant / threat           | Where                                                                   | Finding                                                                                                                                                                                                                                                                                     | Status                                                                                                      |
| --- | ------------------------------- | ---------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| F9  | medium, unconfirmed             | Inv 3, Inv 5 (identity)      | `vaultd/src/tokens.ts`, `api/server.ts` (issuer credential)             | Whoever holds the issuer secret chooses the run, ticket and employee ids of a token. A fresh ticket and employee id start with no taint history, and a fresh run id has no call counts. The F3 and F10 bindings and F2 taint tie work to those ids, so they are only as good as the issuer. | **accepted residual risk**                                                                                  |
| F10 | medium, unconfirmed             | Inv 3, Inv 4                 | `vaultd/src/approvals.ts`, `gateway.ts`                                 | A gateway card was bound to the run and the employee only. The issuer can mint another token for the same pair (a crash-resume, or a caller holding the issuer credential), and that token redeemed the approved card.                                                                      | **fixed** `2a53ba3`                                                                                         |
| F11 | low, unconfirmed (availability) | step-up brute force, DoS     | `vaultd/src/stepup.ts`                                                  | The passphrase lockout spans every caller and every name (F5), so wrong proofs from callers that hold no console session, under the owner's name, locked the owner's authenticated session out for the lockout period.                                                                      | **fixed** `803b57f` in vaultd; the console passes a hashed session label (`console/src/handler.ts`, tested) |
| F12 | medium, unconfirmed             | Inv 2, T12 (file roots)      | `vaultd/src/api/local.ts`, `daemon.ts`, `run.ts`, `cli/src/vaultctl.ts` | With no operator `ceiling`, nothing in vaultd pinned file roots: a token's roots were whatever its caller asked for, and a caller that asked for none got every path the vaultd user can reach. The CLI passed a ceiling only when a workspace was given.                                   | **fixed** `9177ee5`                                                                                         |
| F13 | low, unconfirmed (fails closed) | Inv 4, T10 (second approver) | `vaultd/src/approvals.ts`, `passphrase.ts`                              | A second-approver card needs another person with another credential factor (F4). Nothing stores TOTP enrolments and the daemon wires only the shared vault passphrase, so such a card cannot be approved at all.                                                                            | **accepted residual risk** (fails closed)                                                                   |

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

## Third pass (F15 to F19)

A third reviewer attacked the git tool, org and learning promotion, the skills registry and signing,
the vault's secret store and the CLI, adapters and intake server. It edited nothing in the repository;
its proof-of-concept scripts ran against real git 2.43 with local paths only, and the orchestrator
re-ran F15 and F16 before fixing them. This is still an internal review, not a substitute for HV-108.
Verdict at the time: **fix first**, because F6 was not closed. F15 to F18 are fixed with
regression tests; F19 is accepted residual risk and documented.

| Id  | Severity           | Invariant / threat      | Where                                                 | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                 | Status                       |
| --- | ------------------ | ----------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| F15 | high, reproduced   | Inv 3 (F6 not closed)   | `runtime/src/tools/git.ts`, `runtime/src/tools/fs.ts` | Git finds a bare repository by its layout (`HEAD`, `objects/`, `refs/`, `config`), and `fs.write` can write all of those names: only `.git` was blocked. A directory built that way had two `pushurl` lines. `git remote get-url --push` printed the first (inside the roots), the receipt bound only that, and `git push` delivered the commits to both, including a repository outside the roots that stands in for any network host. | fixed (`e693b5b`, `bc25f9c`) |
| F16 | high, reproduced   | Inv 3, Inv 4, T-exec    | `runtime/src/tools/git.ts` (denylist, local target)   | For a push to a local path, git starts `receive-pack` inside the target and drops the `-c` overrides on the way, so the target's own config applies there. A text-only bare repository inside the roots with `core.alternateRefsCommand` ran a shell command as the user on a push that needed only the automatic policy receipt (no card).                                                                                             | fixed (`e693b5b`)            |
| F17 | medium, reproduced | Inv 8 / secrets at rest | `vault/src/secrets.ts`                                | With write access to the file only (no key), copying an older sealed `payload` over the row restored a host binding that `setHosts` had narrowed. `setHosts` did not bump `version` and the AAD held the row id only, so the old payload still authenticated and its sealed version still matched the plaintext column. The header comment claimed the opposite.                                                                        | fixed (`0e78261`, `f041acc`) |
| F18 | low, reproduced    | Inv 7                   | `skills/src/registry.ts`                              | The downgrade floor lived only in the per-level `state.json` and vanished when versions were removed. With signed v1 and v2 installed at team level, `demote(v2 -> quarantine)` left the level with no record, and the old signed v1 installed and became active.                                                                                                                                                                       | fixed (`0e78261`, `3254520`) |
| F19 | medium, lead       | Inv 3, Inv 5 (identity) | `adapters/src/teacher/runner.ts`, `cli/src/state.ts`  | The teacher child gets the real `HOME` and `XDG_*` (its own login needs them). A teacher CLI with read tools, or Codex with `--sandbox read-only`, can read `$HADES_HOME/vault-state.json`, which holds the issuer secret (and the console bearer in TCP mode). This is the F9 class, applied to a third-party agent. Not run as a script; read from the code.                                                                          | **accepted residual risk**   |

### Third-pass notes

- **F15** (`e693b5b`, `bc25f9c`). Every git call, including the push URL lookup and the config scan,
  runs with `safe.bareRepository=explicit`, set through `GIT_CONFIG_COUNT` in the environment so the
  model cannot change it. The tool refuses to run on a git older than 2.38, which would ignore the key,
  and `hades doctor` warns about it. The push URL is read with `--all` and a remote with more than one
  push URL (or more than one `url` and no `pushurl`) is not bound or pushed to. A config scan that
  fails is now a refusal; it used to read as "nothing dangerous". `gh` runs git in the same directory
  and gets the same guard. Regression tests: `packages/runtime/test/git-bare-repo.test.ts` (the attack
  built through the real file tool and run against real git, with a control that shows the layout is a
  repository without the guard).
- **F16** (`e693b5b`). Local-path push targets are off unless the operator sets `allowLocalPush` (tests
  and demos do; the CLI does not). When on, the target must be a plain repository directory (no `.git`
  file or link, no alternates), its config may hold only layout keys and receive deny switches, read
  with `git config --file` (which runs nothing), and no hook may be executable. The denylist for a
  working repository also names `core.alternateRefsCommand`, `diff.external`, `pager.*`,
  `uploadpack.packObjectsHook` and `receive.procReceiveRefs`. The test includes a control showing that
  git itself runs the target's command on a plain local push, so the assertion is not vacuous. Not
  covered: a target swapped between the check of its files and the push (the default of off avoids it).
- **F17** (`0e78261`, `f041acc`). `setHosts` now bumps `version` in the seal, the column and the audit
  entry (`rotatedAt` still means the last rotation), and the version is part of the AAD
  (`secrets.payload.<id>.<version>`, payload format 2), so an older payload put back over a narrowed
  host binding fails authentication. A row restored whole (payload and version column together, from a
  backup say) is authentic, so opening a row also asks the audit log, through a new
  `(subject, action, seq)` index and `AuditLog.newestForSubject`, whether it holds a higher version of
  that row or its deletion, and fails closed with `INTEGRITY` if so; `Vault.open` runs the check for
  every row. Audit entries now carry the row id, because the scrubber can rewrite a path that looks like
  a credential and then unrelated secrets share one subject. What stays: the row check is a tripwire
  that trusts the audit rows it reads. Rolling the audit entries back as well, or the whole database
  file to one older snapshot, leaves a consistent older state that only an audit anchor kept elsewhere
  (`verifyChain({ anchor })`) reveals; threat model T26 says so. Payload format 1 is refused, not
  migrated (pre-release, no vault in the wild). Tests: `packages/vault/test/secrets.test.ts`,
  `audit.test.ts`, `vault.test.ts`.
- **F18** (`0e78261`, `3254520`). A per-name floor, the highest version ever installed at any level, in
  `<root>/floors/<name>.json`. It only goes up, survives `remove` and `demote`, and a damaged file
  refuses installs of that name instead of resetting. `rollback` chooses among versions still
  installed and never lowers it. Side effects the fixer recorded: an older release cannot be demoted
  once a newer one exists anywhere (remove it), and whoever may import into quarantine can raise a
  name's floor (denial of service, not a bypass). The file is plain JSON: it stops downgrades made
  through the registry, not someone who can write the registry directory.
- **F19** (accepted). The teacher runner does not pass the run's token or any secret to the child
  (verified), but the child runs as the same OS user with the real `HOME`, so it can read what that
  user can read. The Claude profile has no built-in tools by default, so it cannot; Codex runs with
  `--sandbox read-only`, which restricts writes and not reads. Controls: run teachers in a container
  or as a separate OS user, and keep `$HADES_HOME` unreadable to that user. Nothing in this repository
  does that for you. The CLI wiring of teacher agents is partial (HV-059), so this is a note for
  operators now and a hard requirement before a teacher runs on real work.

### Claims in the code that did not hold (third pass)

- `secrets.ts` header: "someone with file access cannot widen the allowed hosts": false by rollback (F17).
- The F6 fix note ("file tools refuse to write under `.git`" as the control) and the git tool text
  ("the receipt covers the URL"): both defeated by F15 and F16.
- The quarantine "empty grant layer" (`grantLayerFor`) holds only in isolation: nothing in `runtime`,
  `org` or `cli` applies it when tokens are issued, and no run loads a skill body at all. Today a
  quarantined skill gets no tools or network because nothing uses it. The skills README says so.

### Held up in the third pass

Writing `.git/config` through write, edit and delete (case folding, trailing dots and spaces,
backslashes, symlinked parents); a `core.worktree` escape from a planted git directory; `GIT_*`,
`GIT_SSH_COMMAND` and `SSH_*` reaching git; `-c`, `config` and `remote` subcommands (not exposed);
`insteadOf`, `include`, `sshCommand`, `credential.helper`, `fsmonitor` and filters in the working
repository's config; a model-supplied `remoteUrl` (deleted); a URL that changes between the check and
the push. F8: `resolveGrant` and the gateway judge one grant at a time. Learning promotion: a
confirmation needs a different employee, a recorded clean successful run of the same task type that
started after the candidate existed, one confirmation per employee; personal to team needs two
confirmations, an approved spot check and a signature that verifies against an `org-security` key;
department and company levels go through a card built from stored data. `mayActWithoutCard` is false
for reserved classes. Org cards are bound to `hashArgs` of stored state, refuse non-human deciders and
treat a late approval as expired. The intake MCP server exposes `submit_goal`, `goal_status` and
`list_charters` only. The teacher runner uses an argument array with no shell, kills the process
group, allowlists the environment and does not pass the run's token.

### Not covered by the third pass

Leads, not verified with a script: audit-log head rollback with a saved head row plus tail truncation
(documented as the "older snapshot" class); recovery key and passphrase change flows; the blob store
and atomic writes; the skill install race (documented: one writer at a time); the quarantine judge's
model-family check; CLI argv and log leakage; the console after F11; signature replay across levels
(a signature is not bound to a level, so level checks rest on the key's role and on cards).

## Fourth pass (F20 to F24)

A fourth reviewer attacked the git and gh tools after the third-pass fixes, and also read the skills
registry and signing, the vault's rollback fix, the CLI and console, and the adapters. It edited
nothing in the repository; its proof-of-concept scripts ran against real git 2.43 with local paths and
a loopback listener only, and the orchestrator re-ran F20 after fixing it. While testing the
fix the orchestrator found a third way a repository's config could change a push (see F20), so the
count of effects below is the orchestrator's, not the reviewer's. Verdict at the time: **fix first**,
because F20 bypassed the control the third pass had just repaired. F20 to F22 are fixed with regression
tests, F24 is documented, and F23 is accepted design risk. This is still an internal review, not a
substitute for HV-108.

| Id  | Severity         | Invariant / threat        | Where                                               | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Status                                               |
| --- | ---------------- | ------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| F20 | high, reproduced | Inv 3, Inv 4, egress, T12 | `runtime/src/tools/git.ts`, `fs.ts`                 | `git mv` renames on disk before it checks the index. After `git add evil`, `git mv -- evil sub/.git` moved a directory the model had written with `fs.write` (`HEAD`, `refs/`, `objects/`, `config`) into place as a repository inside the workspace, and git complained about the index only afterwards. Its config then drove git: (a) `extensions.partialclone` with a promisor remote made a read-only `git log` (no receipt) fetch from a URL of the model's choosing; (b) `remote.<name>.mirror` turned a push with an automatic receipt into a forced update that deleted the target's other branches; (c) `core.worktree` pointed the work tree outside the roots. | fixed (`ee7e6b5`)                                    |
| F21 | medium, partial  | Inv 3, Inv 1 (HOME)       | `runtime/src/tools/gh.ts`                           | `gh` found the repository by running git with the user's own global config, no `-c` hardening and no config scan, so a repository that names `core.fsmonitor` or a clean filter ran it under `gh` although the git tool refused the same repository (reproduced with plain git under gh's old environment; gh itself was not run). `gh` also took the target repository from the remotes of `cwd`, so an approval for `pr create` did not say where it wrote.                                                                                                                                                                                                              | fixed (`ee7e6b5`)                                    |
| F22 | low, reproduced  | Inv 7                     | `skills/src/registry.ts`, `floors.ts`, `signing.ts` | Build metadata has no precedence in semver. A signed `2.0.0+rebuild` with other content installed beside `2.0.0` and became active: the downgrade checks compare by precedence (equal, so not older), `version-exists` and revocations compare the string (a different release). A revocation of `name@2.0.0` did not name it. Separately, `VersionFloors.raise` read the floor and then wrote it, so two raises at once could leave the lower value written last.                                                                                                                                                                                                         | fixed (`31efd01`)                                    |
| F23 | low, design      | Inv 7                     | `skills/src/signing.ts`, `registry.ts` `promote`    | A signature binds name, version, content hash, signing time and key id, not a level. A signature by an `org-security` key verifies at every level from personal to company, and `promote` takes no card, so the level a skill reaches rests on the caller and on the key's role.                                                                                                                                                                                                                                                                                                                                                                                           | **accepted design risk**                             |
| F24 | low              | Inv 8 (privacy)           | `adapters/src/teacher/profiles.ts`                  | The header said "nothing long or private in `ps`". Claude Code's system prompt (up to 60,000 characters) is the value of `--append-system-prompt=` and Qoder's whole prompt is the value of `-p`, so both are readable by any local user in `/proc/<pid>/cmdline` while the CLI runs.                                                                                                                                                                                                                                                                                                                                                                                      | documented, claim corrected (`7cf623e`); not changed |

### Fourth-pass notes

- **F20** (`ee7e6b5`). The git tool refuses any `cwd` or path with a `.git` segment, as written and as
  resolved (a link to `.git` counts), for every subcommand: `hasGitSegment` in `path.ts`, now shared
  with the file tools. It folds case, trailing dots and spaces, `git~1`, an NTFS stream suffix and the
  zero-width characters HFS+ ignores. The config scan also refuses `extensions.partialclone`,
  promisor, mirror and proxy remote keys, `core.worktree`, `http.*`, `protocol.*`,
  `submodule.*.update`, `submodule.recurse` and the push keys that widen a push (`push.followTags`,
  `push.recurseSubmodules`, `push.pushOption`, `push.gpgSign`). Every git call sets
  `GIT_NO_LAZY_FETCH` (git 2.44 and newer), so a promisor remote that gets past the scan still
  fetches nothing. `push` needs a remote and a branch and sends exactly
  `refs/heads/<branch>:refs/heads/<branch>` with `--no-follow-tags` and `--recurse-submodules=no`.
  The explicit `src:dst` matters: **git takes the destination, and the `+` that forces it, of a bare
  branch name from a matching `remote.<name>.push`**, so with `+refs/heads/*:refs/heads/*` in the
  repository's config the old `git push origin main` force-overwrote a diverged branch the approver
  had seen as a plain push (the orchestrator reproduced this; the reviewer had reported only the
  mirror case). A full refspec takes nothing from config and git refuses it together with a mirror
  remote. There is no way to push a tag now. Regression tests: `packages/runtime/test/git-dotgit.test.ts`
  builds the attack through the real file tool and runs it on real git, with controls that show git
  itself plants the directory, forces the bare name and mirrors, so the assertions are not vacuous; with
  the `.git` check and the explicit refspec taken out again, 6 of its tests fail. Not covered: the denylist is a list of known keys,
  not a proof, and the explicit refspec, `GIT_NO_LAZY_FETCH` and the planting check are the second lock;
  a filesystem that folds names some other way than `hasGitSegment` does is not covered; only Linux has
  been run. A repository the operator did not make should be run in a container.
- **F21** (`ee7e6b5`). `gh` now needs git 2.38 or newer, refuses a `cwd` with a `.git` segment, and runs
  the same config scan as the git tool (a directory that is not a repository is allowed, because
  `--repo` works anywhere). Its git children get the git tool's switches through the environment
  (`GIT_CHILD_ENV`: `safe.bareRepository`, no hooks or fsmonitor, no user or system config, no prompts,
  no lazy fetch). `create` and `comment` must name `repo`, so the receipt's argument hash and the card
  say where the write goes. `gh pr create` is believed not to push a branch when prompts are off (it
  stops and asks for a pushed branch or `--head`); that is gh's behaviour as read from its source, not
  something this tool enforces, and the real `gh` has not been run against it. Tests: `packages/runtime/test/gh-hardening.test.ts`, which
  includes a real-git control that shows `core.fsmonitor` running under the old environment. Not
  covered: `gh` keeps the real `HOME` (its login lives there), so its git children can read
  `~/.netrc` and gh's own token file; the git tool sets `HOME=/dev/null` and gh cannot.
- **F22** (`31efd01`). `install` refuses a version with build metadata (`invalid-manifest`) at every
  level, and `RevocationList.find` ignores build metadata when it matches. `VersionFloors.raise` runs
  one at a time per floor file across every registry object in the process. Across processes the race
  stays (there is still no lock file). Tests: `packages/skills/test/build-metadata.test.ts`; with the
  fix removed, 5 of its 7 tests fail, including the race test.
- **F23** (accepted). Making a signature level-bound would need a signed payload with a level and a
  card on `promote`; neither exists, and both belong with the signing command (HV-124). Today the
  controls are the key's role in the keyring and the caller of `promote`. No run loads a skill body
  yet, so the level has no effect on anything that runs.
- **F24** (documented). The Claude profile's inline system prompt and Qoder's prompt stay on the
  command line, because moving them needs a flag that reads a file or stdin and that has not been
  checked against the real binaries. The header and the adapters README now say so. Run teachers as a
  user nobody else shares the machine with.
- **A test that depended on the date.** The CLI tests fixed the commands' clock at 2026-11-30 12:00 UTC
  while the in-process vaultd read the wall clock, so every card the CLI created (a three-day TTL from
  the fixed time) was "already expired" once the real date passed 2026-12-03 12:00 UTC: 25 tests
  failed with no code change (`c1173ae`). The demo had the same split in the product code and now
  gives vaultd the clock it gives the company. This was not a security finding, but it is the same
  class as the "fake clocks" rule in CLAUDE.md, and a reminder that a fixed date in a test is a
  deadline.

### Claims in the code that did not hold (fourth pass)

- The git tool text: "No force options exist." True of the arguments the model could pass, false of
  what git did with the repository's config: a bare branch name was forced by `remote.<name>.push`
  (F20).
- The third pass's "Held up" line about a `core.worktree` escape from a planted git directory: held
  only while nothing could plant one. `git mv` could.
- The runtime README: "There is no move tool". True of the tools, but `git mv` is one.
- `profiles.ts`: "nothing long or private in `ps`" (F24).
- The skills registry's downgrade and revocation checks, for versions that differ only in build
  metadata (F22).

### Held up in the fourth pass

The console (Host allowlist, Origin, CSRF compared in constant time, `no-store` and `no-referrer`,
single-use hashed launch key, the cookie set only on launch); goal intake (a draft, tainted, with a
per-connection cap; nothing found); the CLI's handling of the passphrase (stdin to the daemon, an
environment of `PATH` only, state files 0600 and directories 0700; `init --json` prints the recovery
key by design); skill names (a strict pattern, no normalisation), revoked keys (refused at install
and at open) and the F17 AAD (the version is in it).

### Not covered by the fourth pass

Leads, not verified with a script: the F17 audit cross-check matches rows by the scrubbed subject
and `data.id`, and the scrubber's state changes over time (retired values drop out on lock or
restart, new ones come in), so an entry written under one sanitisation may not be found under
another and an older row would be accepted; the quarantine judge's family check lets a declared
family override the table and misreads distilled models (`deepseek-r1-distill-llama` reads as
`meta`); keystore recovery and passphrase change (not exposed); the blob store; error messages of the
CLI outside debug mode are not scrubbed; MCP trust.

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

After four passes, what no one has attacked yet: the vault package beyond the secret store (scrubber
bypasses and ReDoS were fuzzed, not reviewed; recovery key, blob and atomic-write behaviour; audit
truncation and checkpoints were only skimmed); the runtime path-check-then-open race (documented);
MCP trust; skill scanner evasion beyond fuzzing; egress fragment redaction and concurrent redemption
races; and the leads listed under each pass. Passes three and four covered the git and gh tools, the
skills registry and signing, org and learning promotion, the CLI, console and adapters at the level of
reading and proof-of-concept scripts.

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
