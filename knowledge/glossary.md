# Glossary

Terms as this repository uses them. Where a word has an everyday meaning, this is the narrower one. Names in `code font` are in the source; follow the links for detail.

**Action class.** What a tool call does to the world: `read`, `write-local`, `write-external`, `money`, `trading`, `credential`, `cloud-resource`, `publish` or `irreversible`. vaultd's catalog assigns it, never the runtime. See **Reserved class** below and the [trust kernel](architecture/trust-kernel.md).

**Anchor.** An audit chain head written down as `<seq>:<hash>` and kept somewhere else. `hades audit verify --anchor <seq>:<hash>` checks that the log still contains it, which catches a tail that was cut off.

**Approval card (card).** A request for a human decision, shown in the console. The text is restated from vault data, never from model text. A card expires to deny. A _tool card_ asks about one exact call; a _decision card_ asks about a charter, a sign-off, a budget or a veto override. See [approvals and receipts](architecture/trust-kernel.md#approvals-and-receipts).

**Audit chain.** The append-only log in the vault. Each entry holds the hash of the one before it, so an edit, a deletion or a reordering breaks the chain. `hades audit verify` checks it.

**Brain.** An employee's thinking: a model tier chosen per task, memory, skills and strategy notes. See [learning](plan/learning.md).

**Capability token (run token).** A signed, short-lived token that vaultd issues for one run and one employee. It carries the grants, the call and cost caps and the run's taint. It can only be narrower than every layer that fed it.

**CEO.** You, the human who directs the company and the only party who can approve reserved actions.

**Ceiling (department ceiling).** The most any employee in a department can ever hold. Roles, skills and lessons can ask for less, never more. See [departments](plan/departments.md).

**Charter.** A goal turned into a title, objectives, success criteria and constraints. Only the CEO confirms it, in the console. See the [operating model](plan/operating-model.md).

**Console.** The approval console: the one place where cards are decided, with a presence check. `hades console` serves it on loopback. See `@hades/console`.

**Department.** A part of the company with teams, roles, guardrails and a hands ceiling. There are thirteen, in three waves.

**Domain key.** One of six independent keys (secrets, memory, knowledge, business, artifacts, audit), derived from the master key, so that one domain's key reveals nothing about another.

**Draft.** A goal that nobody has confirmed. A goal from a coding agent is always a tainted draft ([ADR 0007](adr/0007-coding-agent-goals-are-drafts.md)).

**Egress broker.** The part of vaultd through which every outbound HTTP request passes: allowlist, SSRF checks, size and time limits, credentials injected by handle at the last hop.

**Eval board.** Labelled held-out cases per task type, scores over time and a regression alarm. Used by quarantine evaluation and by graduation.

**Employee.** A role template plus a brain and hands. New employees start on probation at the teacher tier and level G0.

**G0, G1, G2, G3.** Graduation levels for a task type: who executes and how much of the work is reviewed. Thresholds are in [learning](plan/learning.md).

**Gate.** Three things share the word. A _phase gate_ (P1 to P5) is a suite that must pass before a phase counts as done; the suites run on scripted models. The _gateway_ is vaultd's policy point. The _terms gate_ decides whether a provider's runs may be recorded for learning.

**Gateway.** vaultd's policy decision point for every tool call: token, shape, mode, arguments, class, grant, taint, caps, then a card or a policy receipt, then audit and execution.

**Grant.** A tool pattern, the action classes allowed on it and constraints such as filesystem roots, hosts and call caps. A token carries the intersection of every layer's grants.

**Handle.** A reference to a secret, written `hv-secret://<path>`. It is useless outside vaultd. Each secret is bound to the hosts it may be sent to.

**`hashArgs(tool, args)`.** The hash that binds a receipt to one exact call. It uses `canonicalJson`, a stable serialisation, so equal arguments always hash the same.

**Hands.** The tools an employee can reach, only through the gateway, with a token that can only narrow.

**Held-out set.** Labelled cases never used to distil a skill, kept for testing candidates and measuring graduation.

**Kill switch.** A switch in vaultd that revokes every token and refuses new ones. Engaging needs no proof; resetting needs a presence check. See the [incident runbook](runbooks/incident-kill-switch.md).

**Lesson.** A short, screened note from a run review. At most three per run, none accepted from a tainted trace.

**MCP.** Model Context Protocol. The runtime has a client pool for stdio MCP servers (their output is untrusted), and the goal-intake server is an MCP server that exposes only a draft submission and read-only status.

**Pack.** A department's content as data: role templates, SOPs and skills, loaded and checked by `@hades/packs`.

**Paper trading.** Simulated trading with no path to a broker. It is the only kind of trading in this repository ([ADR 0006](adr/0006-paper-only-trading.md)).

**Port.** An interface between packages, defined in `@hades/schemas`. See [ports](architecture/ports.md).

**Presence check (step-up).** A fresh proof that a human is at the console: the passphrase, or an RFC 6238 one-time code. Rate limited, with lockout. Every approval needs one.

**Promotion ladder.** The levels a skill climbs: personal, team, department, company. Each step needs confirmations or a card, and a signature from a key no agent holds.

**Quarantine.** The state of a new or learned skill: an empty grant layer, so no tools and no network. It leaves only through evaluation, a human spot check and a signature.

**Quarantined reader.** A tool-less model call that turns hostile content into a schema-checked, length-limited summary, so the acting run never reads the raw text.

**Receipt.** A single-use proof, bound to `hashArgs(tool, args)`, that an external write was allowed. The gateway mints and consumes it; the runtime never sees one. For reserved classes it comes from an approved card; for `write-external` vaultd mints a policy receipt itself.

**Recovery key.** A second way to unlock the vault, printed once by `hades init` and stored nowhere. See the [recovery runbook](runbooks/recovery-key.md).

**Reserved class.** `money`, `trading`, `credential`, `cloud-resource`, `publish` and `irreversible`. Each use needs a human-approved card and a receipt, is never auto-approved, and is unavailable to a tainted run.

**Role template.** The default title, skills, grants and tier for a kind of employee. HR intersects its grants with the department ceiling.

**Run.** One execution of the agent loop for one employee, with one token, ending in a result and a trace.

**Scrubber.** The vault component that redacts secrets from traces, logs and tool output: detection rules plus exact-match redaction of every value the vault holds.

**Sidecar.** A separate, pinned, unmodified tool (a scanner, a converter) that an operator installs. The only way copyleft code is used. None ships with this repository.

**Skill.** A folder with a `SKILL.md` and its files: instructions and scripts an employee can load. Hash-pinned, signed and scanned.

**SOP.** Standard operating procedure: the stages a team runs (brief, plan, build, verify, review, deliver, retro), each with the evidence it needs.

**Strategy note.** A versioned note an employee keeps about how to work, screened like a lesson, with rollback.

**Task type.** The unit of graduation, written `<department>.<task>`, for example `software-development.lint-fix`.

**Taint.** A mark on a run that has seen content from outside the trust boundary. A tainted run loses the reserved classes. Only a human clears it.

**Teacher.** The external coding agent (Claude Code, Codex or Qoder) that executes work first, before an employee graduates to its own model.

**Terms gate.** `canRecordForLearning`: no run of a closed provider is recorded for learning until counsel has approved that provider and plan.

**Ticket.** Two meanings. A _work ticket_ is a unit of work inside the company (`@hades/org`). A _build ticket_ is a file in `tickets/HV-###-*.md` that plans this repository's own construction.

**Tier (model tier).** `teacher`, `specialist` or `own`: which kind of model does the work.

**Trace.** A scrubbed record of a run: who executed, the plan, steps, outcome, cost, taint and whether it may be used for training.

**Trust kernel.** `@hades/vault` and `@hades/vaultd`: everything that holds a key or makes a security decision.

**Vault.** The private datastore folder (keystore, SQLite database, encrypted blobs), and the `@hades/vault` package that manages it. **`vaultd`** is the separate trusted process that holds the unlocked vault and serves every decision.

**Veto.** A block that Security, QA & Audit or Legal & Compliance can place on a ticket. Only the CEO can override it, with a card.

**Wave.** The group in which a department becomes available: wave 1 at week 14 of the original plan, wave 2 at week 28, wave 3 at week 38.
