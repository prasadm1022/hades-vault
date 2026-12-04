---
id: HV-125
title: Link a coding agent and route its prompts through Hades
phase: P7
epic: adapters
area: packages/adapters
status: done
priority: p1
depends_on:
  - HV-060
---

## Goal

HV-060 serves the intake MCP server, but nothing put it in front of an agent. A person had to know
the transport, write the client config by hand and invent the rule that says which prompts belong to
the company. Give them one command that registers the server in the agent's own config and writes a
managed instruction block: work goes in through `submit_goal`, a person confirms in the vault
console, and no tool can confirm, approve or sign off.

## Acceptance criteria

- [x] `hades connect claude-code|codex|qoder|json` builds the stdio entry for `hades intake serve`
      from this program and the home, and writes it where the client reads it, or prints it
- [x] The command writes a managed instruction block (markers, idempotent, replaced in place) that
      states the routing rule and that only a person can confirm
- [x] A second run changes no byte and says so; a file that is not the shape expected (invalid JSON,
      a `mcpServers` that is not an object, a damaged marker pair) is reported and never overwritten
- [x] Other servers and the person's own text in `.mcp.json` and `CLAUDE.md`/`AGENTS.md` survive
- [x] `--print` and `connect json` write nothing; a home that is not set up exits 3; a bad target
      exits 2
- [x] Tests: the merge functions, and the command on throwaway projects
- [x] `docs/linking-an-agent.md`, the CLI reference, the package READMEs and the changelog say what
      is verified and what is not

## Notes

- Code: `packages/adapters/src/link/agents.ts` (pure builders and merges), `packages/cli/src/cmd/connect.ts`.
- Verified: the Claude Code `.mcp.json` shape (a stdio server with `command`, `args`, `env`) and the
  Codex `[mcp_servers.<name>]` TOML table are from those clients' own documentation; this repository
  has not run the command against a real Claude Code, Codex or Qoder installation (same caveat as
  HV-059 and HV-060). Codex's config file lives outside the project, so the command prints the TOML
  and writes only the project's `AGENTS.md`; nothing under the user's home is written.
- A home that is not set up is refused rather than linked: the entry would point a client at a
  vault that does not exist.
