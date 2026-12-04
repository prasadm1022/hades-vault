# @hades/vaultd

The trusted process of the trust kernel. `vaultd` holds every key and makes every decision that
matters: it issues and checks capability tokens, classifies tool calls, mints and consumes
single-use receipts, runs approval cards, tracks taint, brokers outbound HTTP with credentials
injected at the last hop, and owns the kill switch. The agent runtime is a client of it and never
holds a secret, a signing key or a receipt key.

Status: first public release (v3.0.0), no external security review. Do not describe it as production-ready.

## Public API

```ts
import {
  // The assembled daemon (needs an unlocked @hades/vault `Vault`)
  startVaultd, // persistent store + vault audit/scrubber/secrets + sockets
  runVaultd, // the whole process start-up: unlock, listen, one ready line, wait, stop (main.ts and the CLI call it)
  // Clients, for the processes that talk to it
  VaultClient, // implements AuditPort, ApprovalPort, TokenIssuerPort, GatewayPort, EgressPort
  ConsoleClient, // decide, clearTaint, kill switch: the vault console only
  // Building blocks, for tests and for other wirings
  createVaultdCore, // every service from injected ports
  createRuntimeApi,
  createConsoleApi, // the two API surfaces, in process
  VaultdServer, // the HTTP server for those surfaces
  SqliteStore,
  MemoryStore, // the `Store` implementations
} from "@hades/vaultd";
```

Services in the core: `TokenService` (ed25519 tokens, revocation, epochs), `narrow` and the grant
helpers (intersection of layers), `ToolCatalog` (vaultd's own table of what each tool does to the
world), `ApprovalService` (cards), `ReceiptBook` (single-use, HMAC-signed, bound to
`hashArgs(tool, args)`), `StepUpVerifier` (passphrase or RFC 6238 TOTP, rate limit, lockout),
`KillSwitch`, `TaintTracker`, `RunCounters`, `EgressBroker`, `Gateway` and `QuarantinedReader`.
`receiptCoverage(auditEntries)` checks that every external write in a log has exactly one
matching, consumed receipt.

### The process

`main.ts` is only argv, stdin, signals and exit codes; the start-up sequence is `runVaultd` (it opens
the vault, makes the `0700` socket directory, listens, hands the ready line to `onReady`, waits for an
`AbortSignal`, then stops and closes). Failures are a `VaultdStartError` with fixed text and a
`reason` of `unlock` or `start`. `hades vault serve` calls the same function.

```
node --import tsx packages/vaultd/src/main.ts --dir <vault dir> [--run-dir <dir>] [--tcp] \
  (--workspace <dir> [--workspace <dir> ...] | --no-workspace)
```

The file tools are held to the workspace folders, or to nothing with `--no-workspace`. vaultd does not
start with neither: without file roots in the operator's ceiling a token's roots are whatever its
caller asked for (F12).

The passphrase is the first line of stdin (never argv or the environment). When the listeners are
up, one JSON line goes to stdout: `{"event":"ready","version":"v1","runtime":<endpoint>,"console":<endpoint>}`.
The parent (the CLI) gives the **runtime endpoint** to the agent process and keeps the **console
endpoint** for the vault console. SIGTERM stops it cleanly and removes the sockets. Failures print
one fixed-text JSON line on stderr and exit 1.

### Wire protocol (v1)

HTTP/1.1 with JSON bodies, over a Unix domain socket (`0600`, in a `0700` directory vaultd checks) or,
where sockets are unavailable, loopback TCP with `Authorization: Bearer <secret>` (a fresh 256-bit
secret per listener and start). Every call is `POST /v1/<route>` with a JSON object, and answers
`{"ok":true,"result":...}` or `{"ok":false,"error":{"code","message"}}`.

| Listener                          | Routes                                                                                                                                                   |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| runtime (given to the agent side) | `audit/append`, `approvals/{request,get,list,wait}`, `tokens/{issue,revoke,kill-all}`, `gateway/{invoke,authorize,report}`, `egress/fetch`, `GET health` |
| console (separate socket/secret)  | `/v1/console/` + `approvals/{get,list,wait,digest,decide}`, `taint/clear`, `kill/{state,all,reset}`                                                      |

The runtime listener has no route that decides, redeems, clears taint or resets the switch: those
paths answer 404 there (tested). `tokens/issue`, `tokens/revoke` and `tokens/kill-all` additionally need the
**issuer credential** (`x-hades-issuer`, generated at start, carried in the runtime `Endpoint` as
`issuerSecret`): `new VaultClient(runOnlyEndpoint(ep))` can authorize, invoke and report but not mint,
revoke or kill. The CLI and orchestrator keep the full endpoint; the agent loop and tool code get the
run-only one. Tool code must still be sandboxed so it cannot reach the sockets or the daemon state file
(ADR 0002); the credential split does not help against code in the orchestrator's own process. Every approval over the console needs a fresh presence proof
(`requireStepUpForAll`), whatever the card asks for; denials need none.

Requests are checked in order and fail closed at the first problem: transport credentials (TCP:
bearer secret, `Host`, no `Origin`), method and exact path, content type, body size (default 2 MiB,
also for chunked bodies), UTF-8 and JSON, JSON safety (depth 32, no `__proto__`), the route's zod
envelope, then the owning service's own zod schema (`TokenRequestSchema`, `ToolCall`, the egress
args, the card input). Payloads are deliberately validated by the service, not by the wire layer,
so a refusal has the same code in process and over the socket and a malformed tool call is audited
by the gateway instead of vanishing at the door. Replies are validated by the clients too.
Errors cross the wire as `{code, message}` and are rebuilt as the same classes (`TokenError`,
`ApprovalError`, `StepUpError`, ...). Anything that is not a vaultd error becomes `internal error`.

## What is real and what is simulated

Real, and covered by tests: token signing and verification, narrowing (with fast-check properties),
the receipt book, approval cards with expiry, second approver and step-up, TOTP against the RFC 6238
vectors, lockout and rate limits (persisted), the kill switch, the egress broker (address
classification, one resolution per hop, redirect re-validation, size and time limits, a transport
that connects to the validated address, exercised against a real loopback server), the gateway
matrix (action class x taint x approval x grant, with the audit entry), taint, the quarantined
reader's schema and length checks, the SQLite store, the HTTP server and clients on real Unix and
TCP sockets, and the daemon as a real child process on a real vault (production key derivation).

Simulated: the egress tests use a fake resolver and transport (nothing leaves the machine); the
reader is tested against a scripted model, so they show the machinery works and say nothing about
model quality; the passphrase check in most daemon tests uses the vault's test-strength KDF.
Windows has not been run: the loopback-TCP path is exercised on Linux only.

## Decisions

- **Classes come from vaultd.** The tool catalog, not the runtime's `ToolSpec.actionClass`, decides
  what a call is. Unknown tools are `irreversible`, so they always need a card.
- **Two kinds of card, never mixed.** Gateway tool cards (`reserved-action`) come only from
  `requestForCall`, restated from the catalog and bound to `hashArgs(tool, args)`; the port cannot
  create one. Decision cards (charter, sign-off, budget, veto override, ...) come through the port and
  may carry a binding (a pseudo-tool name plus the hash of the state shown) for their creator, such as
  org, to re-check when it applies the decision. A binding may not name a catalog tool, and `redeem`
  and `findLiveForCall` look only at gateway cards, so no decision card, whatever it names and
  whoever approved it, can become a receipt or stand in for the gateway's own card.
- **Card text is redacted, then clipped.** A card's title, summary and facts are shown to a human and
  stored in plaintext, so every string passes the vault scrubber first (the same `redact` the gateway
  and the egress broker use), before the catalog clips it: a value cannot straddle the cut and leave
  a piece nothing recognises. For a gateway card only the words shown are made from redacted
  arguments; the class and `hashArgs` come from the real call, so approving still binds the real
  arguments. A scrubber that throws withholds the text. Found by Gate P1.
- **The catalog knows the tools that ship.** `git.draft_pr` is `write-external` (a receipt, no card);
  `git.merge_pr`, `git.mark_ready` and `deploy.production` are listed in their reserved classes
  though the runtime offers no tool for them; `mail-read`, `mail-send` and `calendar` carry the
  classes their manifests declare, with untrusted output. The names are a copy: the drift test in
  `packages/evals` compares them with the real definitions. A connector wired in later registers
  its operations with `catalog.register` (the shape `connectorCatalogEntries` returns); until then
  its tools are unknown, so irreversible.
- **A card is spent only by the run and employee that asked (F3).** The gateway binds a card to the
  `sub` and `employeeId` of the requesting token; `redeem` needs both to match and refuses a caller
  that names no identity. Another employee under the same run id gets a card of its own and cannot
  find or spend the first one. Cards stored before the binding existed fall back to their
  `employee` fact, and without it fail closed.
- **A second approver needs a second credential (F4).** A card that needs two approvers needs a
  presence proof from each, from two different people and with two different factors. The step-up
  verifier names the factor: `totp:<hash of the secret>` (per approver, so one secret under two names is
  one factor), `passphrase:<subject>` (only with `passphraseScope: "per-approver"`) or
  `passphrase:shared`, the vault passphrase, which is one secret for everybody and so can be only one of
  the two. With only the vault passphrase configured, which is what the daemon wires, such a card can
  never be approved (it expires to deny): enrol per-approver TOTP secrets with `core.stepUp.totpSecret`.
  The factors used are recorded in the card record, the audit entry and the card's `decision.factors` fact.
- **A push is held to the grant's hosts (F6).** The catalog gives `git push` a target: the `remoteUrl`
  the runtime's git tool resolved and put in the call, so the receipt's argument hash binds the URL and
  not only the remote's name. The gateway refuses a push with no URL, credentials in it, `ext::`, an
  unknown scheme or a relative path; a network push needs a grant that names the host (an absent
  `hosts` is not enough, unlike for `net.fetch`); a local remote must be inside the grant's roots. The
  runtime's git tool goes further (F15, F16): it binds a remote only when it has exactly one push URL,
  and refuses local-path targets unless the operator turned them on.
- **One grant allows a call, under its own cap (F8).** When several grants match a tool and class, each
  is judged on its own: the call is allowed only if a single grant allows the tool, the class and
  everywhere the call goes (the catalog names the targets: a file call's path, a fetch's host, a git
  call's `cwd` and push URL), and it runs under the first such grant that has room under its own
  `maxCallsPerRun`, with that grant's constraints alone. Roots from one grant are never paired with the
  cap of another (`/a` with cap 1 and `/b` with cap 100 is not 100 calls into `/a`), and each grant's
  calls are counted on its own. `resolveGrant` returns the candidates and the first one's constraints.
- **Receipts never leave.** The gateway mints and consumes receipts itself; callers only name an
  approved card. The runtime port's `redeem` always refuses.
- **Keys are per process.** Signing and receipt keys are generated at start and never written
  down, so a restart invalidates every token and receipt (fail closed). Cards, taint, counters,
  revocations, step-up lockouts and the kill switch persist.
- **Two listeners.** The console is a different socket (and secret over TCP), not a different
  route on the runtime's.
- **A token ceiling vaultd owns (F1).** Every `tokens/issue` is intersected with a layer the caller
  cannot see: the catalog's tools (or `tokenCeiling.tools`) and no reserved class unless the operator
  lists it in `tokenCeiling.allowReservedClasses`. The operator's own `ceiling` (the workspace roots) is
  one more layer, and it is required: see F12 below. A request with no layers is refused. Deployments that want approval cards
  for money, publishing, deploys or irreversible actions must say so explicitly when they start vaultd;
  the in-process demo, the CLI test helper and the eval rig are such operators.
- **Taint follows the work, not the run id (F2).** Taint is kept per run, and also per ticket (per
  employee when a token has no ticket) as a history of entries (employee, run, sources). Every token
  issued for tainted work is tainted whatever taint was requested, and a token issued earlier is
  tainted from the moment its ticket is. Only the console's clear-taint (a human, with a step-up
  proof) lifts a run's taint and the entries that run left; entries stay as history, marked cleared,
  and an approval card shows them (`taint.ticket`, `taint.employee`, `taint.run`). A token's own
  taint claim still seeds its run once, so clearing the work does not clear runs that were already
  tainted by an earlier token: clear those runs too.
- **Runtime audit entries are namespaced** (`actor` `runtime:<x>`, `action` `runtime.<x>`) so they
  cannot pass for vaultd's own records such as `gateway.allow` or `kill.reset`.
- **Presence checks are serialised and persisted**, so parallel guesses are judged against one
  failure count and a crash is not a way to reset a lockout or replay a TOTP code. The daemon passes
  the vault's own store to the verifier, so a lockout survives a restart (tested with a real restart).
- **The passphrase has one limit for all names (F5).** Failures and attempts are counted per subject
  and also across every subject, because the vault passphrase is one secret whatever name is typed
  beside it: 10 failures in a row lock every passphrase proof for 15 minutes, and at most 20 attempts
  are judged per minute (`globalMaxFailures`, `globalMaxAttemptsPerWindow`). A TOTP proof has only its
  own subject's limit. The limit also locks out the owner for the lockout while someone guesses; that
  is the price of the control.
- **Step-up failures are counted per console session first (F11).** A proof may carry `session`, the
  label of the console session it came from (`[A-Za-z0-9._:-]`, at most 128; set by the console
  process, and a label that does not fit makes the proof invalid). A session has its own failure
  count and rate limit (5 failures lock that session for 15 minutes) and, for the passphrase, the
  name typed beside it is not counted against it. The limits that span callers come second, and
  there are two: one for proofs that name a session and one for proofs that name none, so wrong
  proofs from callers with no session cannot lock out a session. The sessions' limit, once tripped,
  stops every passphrase proof, so rotating labels buys nothing. Per-session state is in memory only;
  the limits that span callers persist. At most 512 sessions are tracked; further labels count as
  anonymous. Callers that send no `session` (the CLI, and the console until it is wired) behave as in F5.
- **A card is spent by the token that asked for it (F10).** A gateway card records the run, the
  employee and the `jti` of the requesting token; `redeem` and `findLiveForCall` need all three, and a
  card stored without a token id is never redeemable. A token the issuer mints later for the same run
  and employee (a crash-resume) has to ask again, and a person approves again; the old card expires to
  deny. The gateway refuses a pending card of another token at once instead of letting the caller wait.
- **The operator ceiling must pin file roots (F12).** `createRuntimeApi`, `startVaultd` and `runVaultd`
  refuse to start unless the `ceiling` has `roots` on every grant. An empty list is allowed and means
  no file access. The filesystem root, a relative root and a missing ceiling are refused. The only way
  round it is `unsafeAllowUnrootedCeiling`, which exists for tests. `runVaultd` checks before it spends
  the passphrase on key derivation. `workspaceCeiling(roots, { allowReservedClasses })` builds the usual
  one (every tool, no reserved class unless listed there and in `tokenCeiling`).
- **The passphrase check** tries the passphrase against the keystore's wrapped key (Argon2id plus an
  AEAD tag check) and discards the key. There is no string comparison to time.

## Known gaps

- `vaultd_kv` rows (card titles and facts, receipt ids and signatures, taint labels, counters) are
  **plaintext in `vault.sqlite`**: `@hades/vault` does not expose a field cipher. They hold no
  secret value, signing key or token. Wants a `vault.cipher(domain)` accessor.
- The package index also exports the server and key-holding classes, so a runtime that imports
  `VaultClient` loads (but never runs) them. `test/isolation.test.ts` pins the client's own import
  graph and that `@hades/vault` is only loaded lazily; a true client-only entry needs a package split.
- Unix sockets are protected by directory permissions only (no peer-credential check). The `--tcp`
  secrets are printed to stdout for the parent. The daemon does not notice its parent dying.
- No rate limit on `audit/append` or other runtime calls beyond connection, header and body limits;
  malformed requests are counted in `server.stats()` but not audited (a flood would flood the log).
- No TOTP enrolment storage: pass `core.stepUp.totpSecret` to `startVaultd`. Key rotation is
  supported by `TokenService` (`verifyKeys`) but not wired to a persisted key.
- The second approver is whoever the console says it is (`by`); there is no user directory, and
  nothing stores TOTP enrolments: until `core.stepUp.totpSecret` is wired (the CLI does not),
  cards that need a second approver cannot be approved.
- Nothing runs `receiptCoverage` on a schedule.
- F11 is only half wired: `packages/console` does not send `session` in the proofs it builds
  (`decideCard`, the kill reset, the taint clear), so until it does every proof is anonymous and the
  behaviour is F5's. It should send a hash of its session id, never the cookie value.
- Accepted residual risks of the second internal pass (`knowledge/security/review-internal.md`): whoever
  holds the issuer secret chooses run, ticket and employee ids (F9: tool code must be sandboxed from
  vaultd's sockets), and second-approver cards cannot be approved until TOTP enrolments exist (F13: fails
  closed).
- A run whose token expires while a card is pending asks again (F10); the person approves again.
- Fuzzing (HV-109) covers request parsing, tokens, narrowing, receipts and egress, with fixed seeds; the
  longer run is by hand (`HV_FUZZ_RUNS`) and no scheduled job runs it. See "Fuzzing and property tests".
- Only the connectors that ship are in the catalog, and nothing runs a connector's code behind the
  gateway yet: classification exists, execution does not.
- The vault scrubber matches one string at a time, so a credential reflected in two halves across two
  egress responses is not redacted (Gate P1, `split-across-two-responses`).
- The egress transport and system DNS resolver have only been run against loopback.

## Tests

```
npm run typecheck -- vaultd
npx vitest run packages/vaultd
```

`contract-suite.ts` is the port contract: `contract.test.ts` runs it in process, over a Unix socket
and over loopback TCP. `server.test.ts` is the hostile side of the socket. `main.test.ts` starts the
real daemon as a child process with the production key-derivation settings (about three seconds).

### Fuzzing and property tests (HV-109)

`test/fuzz-*.test.ts` use fast-check against the surfaces an attacker reaches. `npm test` runs them with a
fixed seed per suite and a small number of cases (about four seconds of wall time in all); the same suites run longer
with environment variables, and a failure prints its seed and the shrunk counterexample.

```
HV_FUZZ_RUNS=20000 npx vitest run packages/vaultd/test/fuzz   # more cases per property (cost-weighted)
HV_FUZZ_SEED=4242 HV_FUZZ_RUNS=20000 npx vitest run packages/vaultd/test/fuzz packages/vault/test/fuzz \
  packages/runtime/test/fuzz packages/skills/test/fuzz         # another seed, all four packages
```

| File                  | What is thrown at what                                                                                                                                                                                                                 | The claim                                                                                                                                                                    |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fuzz-routes.test.ts` | Random JSON, near-miss envelopes, arbitrary bytes, duplicate keys, `__proto__`, deep and huge bodies, odd methods, paths and content types, TCP bearer, Host and Origin combinations and raw sockets, to every route of both listeners | A result or a typed refusal, quickly; no 5xx; the server stays up; `Object.prototype` untouched                                                                              |
| `fuzz-tokens.test.ts` | Edited, spliced and truncated tokens; random layers of grants; receipts (wrong, forged, parallel, expired, a random order over many); random cards through the port; `hashArgs` on non-JSON                                            | A token verifies only as the exact string issued; narrowing never widens and is order independent; a receipt is spent once, for its own call; no port card becomes a receipt |
| `fuzz-egress.test.ts` | Every IPv4 and IPv6 spelling of a private address (octal, hex, short forms, mapped, full-width digits), userinfo, ports, redirects, DNS answers mixed public and private, arbitrary strings as URLs                                    | `classifyAddress` agrees with the IANA ranges (Node's `BlockList` is the oracle); nothing private or off the allowlist reaches the transport                                 |

The same kit also covers `packages/vault` (the scrubber), `packages/runtime` (the path guard) and
`packages/skills` (codec and scanner): see `knowledge/security/fuzzing.md` for the full list, the seeds, what
was found and what is not covered. The fuzzing found one bug (a lookalike `[REDACTED:...]` marker carried a
value through the scrubber, fixed with a regression test) and none in vaultd.
