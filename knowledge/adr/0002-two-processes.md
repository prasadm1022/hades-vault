# ADR 0002: Two processes

- Status: accepted
- Date: 2026-11-29

## Context

Agents read hostile content and can be hijacked by it. Any key held in the same process as the agent can be leaked by a prompt injection, and any approval an agent can reach is an approval it can grant itself. The system needs an authority that holds the keys and decides approvals, and that the agent's process cannot read or call except through a narrow door.

## Decision

hades-vault runs as two operating-system processes.

- **`vaultd`** is trusted. It holds the keystore, secrets and audit log, issues capability tokens, decides approvals, mints and consumes receipts, checks step-up, runs the kill switch, brokers every outbound network call and serves the approval console.
- **`hades`** holds no key material. It runs the agent runtime, the company, skills, connectors and the `hades` command. It holds handles and expiring tokens.

They talk over a versioned, schema-validated JSON API on a Unix socket, or on loopback with a bearer secret on Windows. The ports in `@hades/schemas` are the seam: `VaultClient` implements them over the socket, and the same contract tests run in-process and over the socket (HV-026). The console is served by `vaultd`, so approvals are decided inside the trusted process.

## Consequences

- A hijacked runtime can only ask. It cannot read a secret, mint a receipt or approve a card.
- There are two lifecycles to manage, a socket whose permissions matter, and some latency on every tool call.
- The in-process mode is for tests. It gives no isolation and must not be used to run real work.
- On Windows the loopback bearer secret is weaker than socket permissions.
- The boundary protects against a hijacked agent, not against a compromised operating system or another process running as the same user. The [threat model](../security/threat-model.md) says so.
- Stronger isolation (a separate container or machine for `vaultd`) is possible later without changing the interface.

## Amendment (internal review F1): who may issue tokens, and what a token can hold

The first version let whoever reached the runtime socket choose its own grant layers, taint and run id, so one `tokens/issue` call returned every tool with every class. Two controls now sit on that route:

- **A ceiling that vaultd owns.** Every `tokens/issue` over the runtime listener is intersected with a layer the caller never sees. By default it holds only the tools vaultd's catalog knows and **no reserved class**. Money, trading, credentials, cloud resources, publishing and irreversible actions can reach a token only if the operator lists them in `allowReservedClasses` when vaultd starts. A request with no layers is refused, not read as "the ceiling alone".
- **An issuer credential.** `tokens/issue`, `tokens/revoke` and `tokens/kill-all` need a second secret (the `x-hades-issuer` header, on Unix sockets and over TCP) on top of access to the runtime listener. `authorize`, `invoke`, `report` and `egress/fetch` do not. The `hades` command and the orchestrator hold both; the agent loop and the tools get `runOnlyEndpoint(endpoint)` and only ever see the run tokens they were handed.

What this does not do: code that runs in the same process as the orchestrator, or as the same operating-system user, can still read the issuer secret. **Tool code must additionally be sandboxed so that it cannot reach vaultd's sockets or the daemon state file** (a container with no socket mount, as the threat model already asks for `exec`). Until that sandbox exists, treat the runtime listener as trusted code only; the credential split limits what a tool that holds only the run endpoint can do, and the ceiling limits what even the orchestrator can mint.
