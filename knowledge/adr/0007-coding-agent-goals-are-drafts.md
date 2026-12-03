# ADR 0007: Coding-agent goals are drafts

- Status: accepted
- Date: 2026-11-29

## Context

People will type goals into Claude Code, Codex or Qoder, which also act as teachers. Those sessions read files, web pages and tool output. A session that has read a malicious file can write convincing text that claims to be the user, or call a tool to confirm its own request. Treating its input as the user's would put the approval authority inside the attacker's reach.

## Decision

- A goal whose source is `coding-agent` always starts as a tainted draft. The taint passes into the run tokens of everything derived from it (HV-056).
- The intake MCP server exposes only `submit_goal`, which creates a draft, and read-only status tools. No tool can confirm a charter, approve a card or sign off work (HV-060).
- A charter is confirmed, reserved actions are approved and completion is signed off only in the vault console, which `vaultd` serves, with a presence check (step-up). Nothing the coding agent can call reaches that surface.
- Cards are restated by the vault from stored data, so a draft cannot dress up a request.

## Consequences

- The user switches to the console to confirm. That friction is deliberate.
- The coding agent can read status. Status carries no secrets and no approval material.
- A plausible but malicious charter is still possible: the user must read what they confirm (threat T03).
- Tests: a coding-agent goal cannot become active without console confirmation (HV-049), and the intake server has no approving tool (HV-060).

## Update (2026-12-03)

As built, the console is served by `hades console` on loopback, using `vaultd`'s console endpoint, not by `vaultd` itself, and `hades approve` at a terminal is a second approval surface with the same presence check (a person at a terminal, a typed passphrase or a TOTP code). Nothing a coding agent can call reaches either: the intake server is its own stdio process with no approving tool, and `hades approve` refuses a caller that is not an interactive terminal.
