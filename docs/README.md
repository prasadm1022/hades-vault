# Documentation

User and contributor guides for hades-vault. Start with the quickstart.

hades-vault is pre-release. It has had no external security review. Do not use it to protect anything you cannot afford to lose. Trading is paper only.

- [Quickstart](quickstart.md): build the command, run the offline demo, make a vault, give a goal and approve it.
- [Concepts](concepts.md): goals, charters, departments, teams, employees, vaultd, cards, taint, skills, budgets, learning and the kill switch.
- [CLI reference](cli.md): every `hades` command with its options and exit codes.
- [Linking a coding agent](linking-an-agent.md): put the goal-intake MCP server in front of Claude
  Code, Codex or Qoder, and the rule that sends work through Hades instead of around it.
- [Writing a pack](writing-a-pack.md): role templates, SOPs and skills for a department, and the limits the loader enforces.
- [Writing a connector](writing-a-connector.md): the connector SDK, the credential rule, read and write classes, mocks and what a real connector still needs.
- [Simulated vs real](simulated-vs-real.md): what runs for real, what is a mock or a script, and what is not done.

Elsewhere in the repository:

- [Architecture overview](../knowledge/architecture/overview.md) and the [trust kernel](../knowledge/architecture/trust-kernel.md).
- [Runbooks](../knowledge/runbooks/dev-setup.md): dev setup, the recovery key, the kill switch, adding a department or a connector.
- [Security invariants](../knowledge/policies/security-invariants.md) and the [threat model](../knowledge/security/threat-model.md).
- [Glossary](../knowledge/glossary.md) and the [ticket index](../tickets/INDEX.md).
- [Contributing](../CONTRIBUTING.md).
