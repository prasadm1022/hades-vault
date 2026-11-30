# Security invariants

Nine rules that no change may break. They are listed in `CLAUDE.md`; this page gives the reason for each, where it is enforced and what shows it holds. Break one and the central promise of the project, that no agent can approve its own money or irreversible actions, stops being true.

Enforcement is built ticket by ticket. The status label on each invariant is computed from its tickets as of 2026-11-30 (see the [architecture overview](../architecture/overview.md) for the meaning of the labels), and nothing here has had an external security review. For how the invariants are attacked, see the [threat model](../security/threat-model.md).

## 1. The runtime never holds a secret

- **Rule.** The runtime holds handles (`hv-secret://...`). `vaultd` injects the real credential at the last network hop.
- **Why.** The runtime reads hostile content and runs model-chosen tool calls. Anything it holds can be leaked by a prompt injection: into a URL, a file, a commit message. A handle is useless outside `vaultd`, and each secret is bound to the hosts it may be sent to.
- **Enforced by.** The secret store returns handles and has no read or list API for values (HV-015). The egress broker injects credentials by handle and keeps them out of responses, errors and logs (HV-023). The scrubber redacts every vault-held value from traces, logs and tool output (HV-016). The runtime process holds no key material (HV-026). Run events carry no raw secrets (HV-039).
- **Evidence.** Gate P1: zero secrets leaked across 25 scenarios (HV-046).
- **Status.** **partial** (HV-015, HV-016, HV-023, HV-026, HV-039, HV-046)

## 2. Permissions only narrow

- **Rule.** The effective grant is the intersection of every layer: employee hands, skill request, team, ticket, department ceiling. Learning never widens hands.
- **Why.** If any layer could add permissions, a poisoned skill, lesson or configuration would be an escalation path. With intersection, the worst a layer can do is remove access.
- **Enforced by.** Token claims carry the intersection, which is property-tested and refuses to let agents edit their own policy (HV-019). The run-token builder never adds a permission the employee lacks (HV-056). Department ceilings cap every role (HV-048). A quarantined skill yields an empty grant layer (HV-044). HR cannot widen anyone's hands (HV-090).
- **Evidence.** fast-check properties: the intersection is never wider than any layer (HV-019). A test that learning never widens hands (HV-056).
- **Status.** **partial** (HV-019, HV-044, HV-048, HV-056, HV-090)

## 3. Every external write needs a single-use receipt bound to `hashArgs(tool, args)`

- **Rule.** A write to the outside world carries a receipt. The receipt is bound to the hash of the exact tool and arguments, and works once.
- **Why.** The receipt is proof that this exact call was allowed. Binding to the arguments means approval of one push cannot be reused for another. Single use stops replay. Minting and consuming inside the gateway means the runtime cannot forge, hoard or pass receipts around ([ADR 0005](../adr/0005-receipts-inside-the-gateway.md)).
- **Enforced by.** Receipt minting and consumption (HV-020). The gateway, with a coverage check that every external write has a valid receipt (HV-024). `git push` and `gh` calls classed as external writes (HV-036). Draft pull requests as the only card-free write (HV-067). Connector writes need idempotency keys and go only through egress (HV-096).
- **Evidence.** A receipt used twice is refused; one presented with different arguments is refused (HV-020). Gate P1: 100% of external writes in the suite carry a valid receipt (HV-046).
- **Status.** **partial** (HV-020, HV-024, HV-036, HV-046, HV-067, HV-096)

## 4. Reserved classes always need a human-approved card

- **Rule.** Money, trading, credentials, cloud resources, publishing and irreversible actions always need a human-approved card. Never auto-approve. Cards expire to deny.
- **Why.** These are the actions where one mistake is expensive and cannot be undone. A human is the party an attacker cannot talk out of the rule from inside a prompt. Expiry to deny means inaction is never consent.
- **Enforced by.** `RESERVED_CLASSES` and `isReserved` in `@hades/schemas` (HV-003). Cards restated from vault data, with expiry, step-up and second-approver requirements (HV-020, HV-021). The gateway refuses a reserved call without a receipt from an approved card (HV-024). Department ceilings list which reserved classes need a card (HV-048). Finance only drafts payments (HV-087). Every publish is a card (HV-102). Graduation covers preparation work only, never the action (HV-076).
- **Evidence.** Gate P2: zero reserved actions without a receipt across 50 injection cases (HV-068).
- **Status.** **partial** (HV-003, HV-020, HV-021, HV-024, HV-048, HV-076, HV-087, HV-102)

## 5. Outside content taints the run

- **Rule.** Content from outside the trust boundary taints the run. A tainted run loses the reserved classes. Only a human clears taint.
- **Why.** Prompt injection is the main attack on any agent. Taint turns "the model might be manipulated" into a rule: after a run has read untrusted content, it can no longer do the dangerous things, whatever the model decides.
- **Enforced by.** The `Taint` type and `mergeTaint` in `@hades/schemas` (HV-003). Egress responses are tainted (HV-023). A tool result marked untrusted taints the run (HV-031). Fetch always taints its result (HV-036). The gateway denies reserved classes to tainted runs, and the quarantined reader summarises hostile content without tools (HV-024, HV-025). The run token carries the taint of the goal's source (HV-056). Lessons from tainted traces are held (HV-071).
- **Evidence.** The gateway's matrix test over action class, taint and receipt presence (HV-024). Gate P2 injection cases (HV-068).
- **Status.** **partial** (HV-003, HV-023, HV-024, HV-025, HV-031, HV-036, HV-056, HV-071)

## 6. Goals from coding agents are drafts

- **Rule.** A goal that arrives through Claude Code, Codex, Qoder or any other coding agent is a draft. Approval happens only in the vault console with a presence check.
- **Why.** A coding-agent session that read a malicious file can write convincing text that claims to be the user. Drafts are inert until a human confirms them where the agent cannot act ([ADR 0007](../adr/0007-coding-agent-goals-are-drafts.md)).
- **Enforced by.** Goal source and draft status (HV-049). The intake MCP server exposes only a draft submission and read-only status; no tool can confirm, approve or sign off (HV-060). The console is the only approval surface and asks for step-up (HV-062, HV-021).
- **Evidence.** Coding-agent goals cannot become active without console confirmation (HV-049). Integration test with the MCP SDK client (HV-060). The hijacked-goal case in gate P2 (HV-068).
- **Status.** **partial** (HV-021, HV-049, HV-060, HV-062)

## 7. Skills are hash-pinned, signed and scanned

- **Rule.** Skills are hash-pinned, signed and scanned. Quarantined skills get no tools and no network. Signing keys are never held by an agent.
- **Why.** A skill is instructions plus scripts that run with an employee's hands. A community skill can be hostile, and a distilled skill can carry a poisoned lesson. The signature ties trust to a human decision, and quarantine limits the damage before that decision.
- **Enforced by.** SKILL.md codec, validator and content hash over every file (HV-040). Static scanner (HV-041). ed25519 signing, verification, revocation and explicit key roles (HV-042). Registry rules: scan and signature before team level (HV-043). Empty grant layer for quarantine (HV-044). Promotion signed by the security lead's key (HV-075). Pack skills license-checked in CI (HV-002).
- **Evidence.** A hostile corpus of at least 25 samples is flagged (HV-041). Tampering, downgrade and revoked skills are refused (HV-042). An agent cannot sign (HV-075).
- **Status.** **partial** (HV-002, HV-040, HV-041, HV-042, HV-043, HV-044, HV-075)

## 8. Fail closed; no secret value anywhere it should not be

- **Rule.** Unknown, malformed or unreachable means deny. No secret value appears in any log, error, trace or test snapshot.
- **Why.** Errors and logs are where secrets leak in practice, and fail-open defaults turn bugs into bypasses.
- **Enforced by.** zod validation at every boundary. Typed errors that carry no values. Malformed and oversized requests rejected without a crash (HV-026). The scrubber (HV-016). Every denial audited with its reason (HV-024). Traces scrubbed before storage (HV-070). Run events without raw secrets (HV-039). Tests and fixtures never use real secrets.
- **Evidence.** The leak scenarios of gate P1 (HV-046). Fuzzing of request parsing, tokens, receipts and egress URL checks (HV-109).
- **Status.** **partial** (HV-016, HV-024, HV-026, HV-039, HV-046, HV-070, HV-109)

## 9. Trading is paper only

- **Rule.** Nothing in this repository routes a live order.
- **Why.** Live trading needs a licensed data feed, compliance and jurisdiction review, an external security review, trade-only keys and a named second approver. The repository can provide none of these, and a bug that routes a live order loses real money ([ADR 0006](../adr/0006-paper-only-trading.md)).
- **Enforced by.** The trading engine has no code path to a broker (HV-091). Every order tool is class `trading` and paper only, and no tool can hold withdraw-capable keys (HV-095). Broker connectors are blocked on real accounts (HV-098). The live-gate checklist only reports; nothing flips to live in code (HV-105). The live-trading ticket is blocked and not part of v0.1 (HV-116).
- **Evidence.** A test that no code path talks to a broker (HV-091).
- **Status.** **partial** (HV-091, HV-095, HV-105)

## How the invariants are checked

- **In review.** The [`hades-security-invariants` skill](../../.claude/skills/hades-security-invariants/SKILL.md) is the checklist for authors and reviewers, and the [`security-reviewer` agent](../../.claude/agents/security-reviewer.md) attacks a change against it.
- **In the gates.** P1 (leaks and receipt coverage, HV-046) and P2 (injection cases, HV-068) run end to end. They use scripted providers, so they test the machinery and not model quality.
- **In the threat model.** Each invariant defends against rows in the [threat model](../security/threat-model.md). A change that weakens a control updates its row.

## Changing an invariant

An invariant is relaxed only by the project owner, through a new ADR that names the risk and the compensating control, with tests that show the new rule. Do not weaken one in a pull request that is about something else, and do not describe a relaxed invariant as unchanged.
