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
