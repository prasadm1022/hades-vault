# Trust kernel

The trust kernel is layer L0 of the [architecture](overview.md): `@hades/vault` (storage and crypto) and `@hades/vaultd` (the trusted process). It exists so that no agent can approve its own money or irreversible actions, and so that the language models that read hostile content never hold a key. This page describes how it works. The [security invariants](../policies/security-invariants.md) say what must always hold, and the [threat model](../security/threat-model.md) says how it is attacked and what is not defended.

**State of the evidence, as of 2026-12-01.** Every ticket behind the kernel is `done` (HV-011 to HV-026), each with tests. The gate that exercises it end to end, P1 (HV-046), is `done`: 52 scenarios on a scripted model, no secret found on any scanned surface, and 12 of 12 external writes with a consumed receipt. Its first run found two leaks, which were fixed. It does not cover a real model, re-encodings beyond its list, concurrency, the network and TLS, Windows, or a real terminal for the presence check. See the [gate P1 report](../reports/gate-p1.md). The adversarial internal review (HV-110) has not run, and no external review has happened. Treat what follows as a design with tests, not as a verified boundary. Nothing here is production-ready.

## Two processes

- **`vaultd`** holds every key and secret, the audit log, approval state, the token signing key and the receipt key.
- **`hades`** holds handles (`hv-secret://...`) and expiring capability tokens. It never holds a secret value, a signing key or a receipt.

They talk by HTTP with JSON bodies over a Unix socket (mode 0600, in a 0700 directory that vaultd checks), or over loopback TCP with a fresh 256-bit bearer secret per listener where sockets are not available ([ADR 0002](../adr/0002-two-processes.md)). In the CLI, `vaultd` is the same bundled file started as `hades vault serve`; the passphrase reaches it on stdin and nowhere else. Tests can run vaultd in process, which gives no isolation.

There are two listeners with separate sockets (and separate secrets over TCP):

- **Runtime listener,** given to the agent process: `audit/append`, `approvals/{request,get,list,wait}`, `tokens/{issue,revoke,kill-all}`, `gateway/{invoke,authorize,report}`, `egress/fetch` and `health`.
- **Console listener,** kept for the human: approval decisions, the digest, taint clearing and the kill switch. Paths that decide, redeem, clear taint or reset the switch answer 404 on the runtime listener, and a test pins that.

```mermaid
flowchart LR
  subgraph hades["hades process: handles and tokens only"]
    rt["Agent runtime"]
  end
  human(("You"))
  console["Approval console and hades command"]
  subgraph vaultd["vaultd process: holds every key"]
    rl["Runtime listener"]
    cl["Console listener"]
    gw["Gateway"]
    tok["Token service"]
    cat["Tool catalog"]
    tnt["Taint tracker"]
    app["Approvals and receipts"]
    eg["Egress broker"]
    ks["Kill switch"]
    aud["Audit chain"]
    sec["Secrets and scrubber"]
  end
  rt --> rl --> gw
  gw --> tok
  gw --> cat
  gw --> tnt
  gw --> app
  gw --> eg
  gw --> aud
  eg --> sec
  human --> console --> cl
  cl --> app
  cl --> ks
  cl --> tnt
  ks -.->|revokes all| tok
```

## Components

Status uses the [overview's](overview.md) labels, from ticket statuses: **implemented** means every ticket is `done`. Package READMEs list each component's gaps.

| Component                | What it does                                                                                                                                                                                                                                                                                                          | Tickets                | Status          |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | --------------- |
| Crypto and keystore      | AES-256-GCM, HKDF, Argon2id. A master key wrapped separately by the passphrase and by a printed recovery key; one independent key per domain (secrets, memory, knowledge, business, artifacts, audit)                                                                                                                 | HV-011, HV-012         | **implemented** |
| Storage                  | One folder per vault: SQLite through `node:sqlite` (WAL), secrets and business data field-encrypted, an encrypted blob store named by a keyed hash of the content, atomic writes                                                                                                                                      | HV-013, HV-014, HV-018 | **implemented** |
| Secret store and handles | Store, rotate and delete secrets. No list or read API returns a value. A secret is bound to the hosts it may be sent to                                                                                                                                                                                               | HV-015                 | **implemented** |
| Scrubber                 | Detection rules plus exact-match redaction of every value the vault holds, in plain, base64, URL-encoded and whitespace-split forms. Applied to traces, logs and tool output                                                                                                                                          | HV-016                 | **implemented** |
| Audit chain              | Append-only, hash-chained over canonical JSON, encrypted with the audit key; `verifyChain`, anchors, JSON-lines export                                                                                                                                                                                                | HV-017                 | **implemented** |
| Capability tokens        | ed25519-signed, short-lived, bound to a run and an employee, revocable by id. Claims carry the grants, call and cost caps and the taint of the run                                                                                                                                                                    | HV-019                 | **implemented** |
| Grant narrowing          | The effective grant is the intersection of every layer; a ceiling configured in vaultd is intersected into every request                                                                                                                                                                                              | HV-019                 | **implemented** |
| Tool catalog             | vaultd's own table of what each tool does to the world. Unknown tools are `irreversible`                                                                                                                                                                                                                              | HV-024                 | **implemented** |
| Approvals and receipts   | Cards that expire to deny; single-use receipts bound to `hashArgs(tool, args)`; second approver where configured                                                                                                                                                                                                      | HV-020                 | **implemented** |
| Step-up presence check   | Passphrase or RFC 6238 TOTP, rate limited, with lockout; counters persisted so a crash does not reset them                                                                                                                                                                                                            | HV-021                 | **implemented** |
| Kill switch              | `killAll` revokes every token and refuses new ones. Reset needs a presence proof                                                                                                                                                                                                                                      | HV-022                 | **implemented** |
| Egress broker            | Outbound HTTP that goes through it (`net.fetch`, and by design hosted model calls): allowlist re-checked on every redirect, SSRF classification, one DNS resolution per hop, size and time limits, credentials injected by handle at the last hop. git, `gh`, MCP servers and teacher CLIs make their own connections | HV-023                 | **implemented** |
| Gateway                  | The policy decision point for every tool call (below)                                                                                                                                                                                                                                                                 | HV-024                 | **implemented** |
| Taint and reader         | Per-run taint; a tool-less quarantined reader that turns hostile content into a schema-checked, length-limited summary                                                                                                                                                                                                | HV-025                 | **implemented** |
| Server and clients       | The two listeners, strict request validation, `VaultClient` and `ConsoleClient`, and the daemon entry point                                                                                                                                                                                                           | HV-026                 | **implemented** |

## The gateway pipeline

Every tool call passes one pipeline. Each step fails closed and every outcome, allow or deny, is audited with its reason. The order is the one in `packages/vaultd/src/gateway.ts`:

1. **Token.** Verify the signature, expiry and revocation. The kill switch revokes every token, so after it every call fails here.
2. **Shape and mode.** The call is well formed. A vault-side tool must be invoked and a runtime-side tool authorised; mixing them is refused.
3. **Arguments.** Validate them with the tool's schema before any policy step can spend a receipt.
4. **Class.** vaultd's catalog decides what the call is (`read`, `write-local`, `write-external`, `money`, `trading`, `credential`, `cloud-resource`, `publish` or `irreversible`). The runtime's own label is ignored.
5. **Grant.** The token must grant this tool for this class.
6. **Taint.** A tainted run cannot use a reserved class.
7. **Call caps.** A per-run limit on calls, checked before the receipt step so a refused call spends nothing, and committed after it. A run may also hold only a few pending cards (10 by default).
8. **Receipt.**
   - For the six **reserved classes** (money, trading, credential, cloud-resource, publish, irreversible) an approved card bound to the exact arguments must exist. The gateway redeems it into a receipt and consumes it.
   - For **`write-external`** (`git push`, `gh`, an HTTP POST, PUT, PATCH or DELETE, the draft pull request tool) vaultd mints and consumes a policy receipt itself. The receipt is bound to the exact arguments and lets `receiptCoverage` check that every external write in the audit log has exactly one consumed receipt, but it is not a human approval. This class stays open to a tainted run inside its grant, which is why prompt injection can still steer in-grant writes (threats T01 and T02).
9. **Audit** the allow, then **execute** (for tools vaultd runs itself). Locally executed tools are authorised first, then the runtime reports how they went, which feeds audit and taint.

Decisions are serialised, so racing calls cannot spend one card or receipt twice. If a call needs approval, the gateway returns `needs-approval` with a card id, and the runtime waits on it ([data flow](data-flow.md)).

## Approvals and receipts

- **Two kinds of card.** A _tool card_ is created only by `requestForCall`, which restates the call from the catalog and the exact structured arguments, so an agent cannot dress up a bad call in its own words. The port the runtime holds refuses to create one. A _decision card_ (charter, sign-off, budget, veto override and the like) comes through the port and may carry a binding for its creator to re-check, but no decision card can ever become a receipt.
- **Receipts never leave the gateway** ([ADR 0005](../adr/0005-receipts-inside-the-gateway.md)). The runtime names an approved card and nothing more; its `redeem` always refuses.
- **A human decides.** Only the console listener can approve. Every approval needs a fresh presence proof, whatever the card asks for. A denial needs none. The requester can never decide its own card, and a card that needs a second approver needs two distinct people. The second approver is whoever the console says it is: there is no user directory.
- **Cards expire to deny** after 24 hours by default, applied on every read and by a sweep.

## Taint

Content from outside the trust boundary taints the run: egress responses, tool results marked untrusted, files and web pages, and anything a coding agent submitted. Taint travels with the run and with tool results, a tainted run loses every reserved class, and only a human clears taint, through the console with a presence proof ([invariant 5](../policies/security-invariants.md)). Taint does not yet follow data through local files or the memory store (threat T20).

## Keys, restarts and failure

- **Signing and receipt keys are generated per process start and never written down.** A restart invalidates every token and receipt. That is fail closed by design. Cards, taint, counters, revocations, step-up lockouts and the kill switch persist.
- **Unknown, malformed, oversized or unreachable means deny.** Requests are checked in order and fail at the first problem: transport credentials, method and path, content type, body size (2 MiB by default, also for chunked bodies), UTF-8 and JSON, JSON safety (depth 32, no `__proto__`), the route's envelope, then the owning service's schema.
- **No secret in an error or a log.** Errors cross the wire as a code and fixed text. Anything that is not a vaultd error becomes `internal error`.
- **Runtime audit entries are namespaced** (`runtime:` actors, `runtime.` actions), so they cannot pass for vaultd's own records.

## Real, simulated and not built

Real and tested: token signing and narrowing (with property tests), the receipt book, cards with expiry, second approver and step-up, TOTP against the RFC 6238 vectors, lockout, the kill switch, the egress broker against a real loopback server, the gateway matrix of class, taint, approval and grant, the HTTP server and clients on real Unix and TCP sockets, and the daemon as a real child process on a real vault.

Simulated: egress tests use a fake resolver and transport, so nothing leaves the machine; the quarantined reader is tested against a scripted model; most daemon tests use a fast, test-strength key derivation. Windows and macOS have not been run.

Known gaps, from the package READMEs:

- vaultd's own records (card titles and facts, receipt ids, taint labels, counters) are **plaintext inside `vault.sqlite`**. They hold no secret value, signing key or token, but the vault does not yet expose a field cipher for them. Memory and knowledge text is also plaintext in v0.1 ([ADR 0004](../adr/0004-node-sqlite-and-field-encryption.md)); use full-disk encryption.
- Unix sockets are protected by directory permissions only, with no peer-credential check. The daemon does not notice its parent dying.
- There is no rate limit on runtime calls beyond connection, header and body limits, and nothing runs `receiptCoverage` on a schedule.
- No OS keychain backend (HV-113, blocked) and no SQLCipher (HV-112, deferred). A `KeyWrapper` interface leaves room for the first.
- The vault does not rate limit failed unlock attempts: the log is encrypted, so a failed unlock cannot be recorded.
- **Fragment redaction has limits.** The egress broker removes any run of eight or more consecutive characters of an injected credential from a response, so a credential reflected in two halves does not survive. Secrets shorter than 16 characters are matched whole only, and re-encodings of fragments are not covered. The agent loop scrubs the model's own message before it joins the history, and the scrubber's other limits (double encodings, ciphers, homoglyphs) are in the `@hades/vault` README. See the [gate P1 report](../reports/gate-p1.md).
- Property tests and fuzzing of the vault interface are planned (HV-109), as is the internal adversarial review (HV-110).

## Reading the code

Start with `packages/vaultd/src/gateway.ts` (the pipeline), `approvals.ts`, `receipts.ts`, `tokens.ts` and `egress/broker.ts`, then `packages/vault/src/vault.ts` and `keystore.ts`. The port contract suite in `packages/vaultd/test/` runs the same checks in process, over a Unix socket and over loopback TCP.
