# Data flow

Three paths explain most of the system: a goal travelling from charter to sign-off, one tool call passing through the gateway, and a recorded run turning into a skill. Each diagram shows the design, then says what is real and what is simulated, as of 2026-12-01. All of it runs on scripted models in tests and in the offline demo; nothing here has been run against a real model or a real provider key.

The diagrams use the names from the [ports](ports.md) and the [trust kernel](trust-kernel.md). Terms are in the [glossary](../glossary.md).

## 1. One goal, from charter to sign-off

You give a goal. It becomes a draft, then a charter that only you can confirm, then tickets that teams work through, and it ends when you approve a sign-off card built from stored evidence. Every step where a human decides goes through vaultd's approvals with a presence check. `@hades/org` holds the state and never decides for you.

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant Console as Console or hades command
  participant Org as org the company
  participant Vaultd as vaultd approvals and tokens
  participant Runner as Agent runtime
  You->>Org: goal text, source console
  Org->>Org: draft goal, propose charter from a template or a model
  Org->>Vaultd: request card to confirm the charter
  Vaultd-->>You: card restated from stored data
  You->>Console: approve, with passphrase as the presence check
  Console->>Vaultd: decide the card with a step-up proof
  Vaultd-->>Org: card approved, org applies it
  Org->>Org: route to departments, split into tickets
  Org->>Org: HR reuses an idle team or hires roles
  loop each ticket and each stage: brief, plan, build, verify, review, deliver, retro
    Org->>Vaultd: issue a run token, grants intersected
    Vaultd-->>Org: token
    Org->>Runner: run the stage with the token
    Runner-->>Org: outcome, evidence and taint report
  end
  Org->>Org: veto check, at most 3 fix rounds, then escalate
  Org->>Vaultd: request sign-off card from stored evidence
  Vaultd-->>You: card restated from stored data
  You->>Console: approve
  Console->>Vaultd: decide the card with a step-up proof
  Vaultd-->>Org: card approved
  Org->>Org: charter signed off, retro lessons queued for learning
```

What to notice:

- **A goal from a coding agent stays a draft until you confirm its charter in the console.** It arrives through the intake MCP server as a tainted draft. The server exposes only a draft submission and read-only status. Confirmation needs the console and a presence check, so a hijacked coding-agent session cannot confirm its own charter ([ADR 0007](../adr/0007-coding-agent-goals-are-drafts.md)).
- **Cards are restated from stored data.** The text on a card comes from what org stored and hashed with `hashArgs`, not from goal or agent text. Org re-checks the hash when it applies your answer, and refuses a card that changed after you saw it.
- **Hands only narrow.** The run token's grants are the employee's, intersected with the skill, team, ticket and department ceiling. A tainted goal makes a tainted run, which loses every reserved class.
- **A vetoed ticket never reaches `deliver`.** Only a card from you lifts a veto.
- **A stage that needs a reserved action** stops on a card and waits inside the run (diagram 2). The CLI's `run` parks in the same run, because vaultd refuses a card requested by another run.

Real: all of the above in `@hades/org`, vaultd's approvals and tokens, and the `hades` command, tested with a scripted runner and model. Simulated: the model; charters come from the deterministic template. Not built: a scheduler (something has to call `step`). Two processes on the org SQLite file can collide for a moment, and `hades run` does not retry a locked file. See the [operating model](../plan/operating-model.md).

## 2. One tool call through the gateway

The model never acts. It asks, and the agent loop turns each `tool_use` into a gateway decision. The gateway classifies the call from its own catalog, applies the grant, the taint rule and the receipt rule, and only then lets anything happen.

```mermaid
sequenceDiagram
  autonumber
  participant AL as Agent loop
  participant Model as Model provider
  participant GW as vaultd gateway
  participant Appr as vaultd approvals
  actor You
  participant Exec as Tool or egress broker
  AL->>Model: messages and tool specs, sent through egress with the key by handle
  Model-->>AL: tool_use with a name and arguments
  AL->>GW: authorize or invoke the call, with the run token
  GW->>GW: token, shape, mode, arguments, class, grant, taint, call caps
  alt reserved class and no approved card yet
    GW->>Appr: request a card restated from the catalog and the exact arguments
    GW-->>AL: needs-approval with a card id
    AL->>Appr: wait for the card
    You->>Appr: approve in the console, with a presence check
    Appr-->>AL: card approved
    AL->>GW: the same call again, naming the card
  end
  GW->>GW: redeem the card or mint a policy receipt, bound to the hash of tool and arguments, and consume it
  GW->>GW: audit the allow with the receipt id
  alt vault-side tool
    GW->>Exec: execute, credential injected by handle at the last hop
    Exec-->>GW: content and taint
    GW-->>AL: outcome
  else runtime-side tool
    GW-->>AL: allow, with the roots and hosts it may use
    AL->>AL: run the tool inside those constraints
    AL->>GW: report how it went
  end
  AL->>AL: scrub, wrap outside content as untrusted, merge taint, feed back to the model
```

What to notice:

- **The class comes from vaultd's catalog, never from the runtime.** An unknown tool is `irreversible`, so it needs a card.
- **The runtime never sees a receipt.** It names an approved card. The gateway redeems it, binds the receipt to `hashArgs(tool, args)`, consumes it once, and audits it ([ADR 0005](../adr/0005-receipts-inside-the-gateway.md)). Swapping the arguments after approval changes the hash and the call is refused.
- **Reserved classes need a human; `write-external` gets a policy receipt.** For `git push`, an HTTP write or a draft pull request, vaultd mints and consumes its own receipt, which proves the call passed policy but is not a human approval.
- **A tainted run is denied reserved classes** at the taint step, before any card is asked for.
- **Every outcome is audited,** denials included, with the reason and the hash of the arguments.
- **If the report cannot be delivered** the runtime withholds the result and stops the run.
- **Results are untrusted.** Anything that came from outside is scrubbed, clipped, wrapped in an untrusted envelope and merged into the run's taint before the model sees it.

Real and tested: the whole gateway matrix of class, taint, approval and grant; receipts; the loop; the egress broker against a loopback server. The loop scrubs the model's own message before it joins the history, and the egress broker removes fragments of an injected credential from a response; gate P1 found both leaks on its first run and they are closed, with stated limits ([report](../reports/gate-p1.md)). Simulated: the provider (scripted), DNS and transport in egress tests. Unproven: a real provider call. It is a POST that vaultd classes as an external write, and no built-in role holds `net.fetch` for the provider host, so a real call would be denied until model calls get their own grant ([`@hades/cli` README](../../packages/cli/README.md)).

## 3. One learning loop

A finished run is recorded, reviewed and, if it repeats, distilled into a candidate skill that has to survive quarantine and signatures before anyone relies on it. In parallel the graduation manager decides, per task type, whether the teacher or the employee's own model should do the work.

```mermaid
flowchart TB
  run["Run events from the agent loop"] --> rec["TraceRecorder: scrub, provider-terms gate, taint"]
  rec --> arch["TraceArchive: sealed at rest"]
  arch --> rev["RunReviewer: 0 to 3 lessons per run"]
  rev --> book["LessonBook: held if the run was tainted"]
  arch --> dist["Distiller: 3 or more similar successes"]
  dist --> cand["Candidate skill or SOP: quarantine, no tools, no network"]
  cand --> qe["QuarantineEvaluator: held-out cases, judge from another model family, injection suite"]
  board["EvalBoard: held-out cases per task type"] --> qe
  qe --> spot["Human spot check in the console"]
  spot --> ladder["PromotionLadder"]
  ladder -->|"2 independent confirmations and a security-lead signature"| team["Team level"]
  team -->|"approval card and a signature"| wide["Department, then company level"]
  run --> grad["GraduationManager: G0 to G3 per task type"]
  board --> grad
  grad -->|"level written to org"| router["ModelRouter chooses teacher or own model"]
```

What to notice:

- **The terms gate comes first.** If the executor's provider and plan are not approved for learning, the trace keeps only metadata (outcome, cost, executor) and nothing downstream sees its steps. Today every closed provider is blocked, because counsel's review (HV-006) is blocked on an outside party.
- **A tainted run teaches nothing automatically.** Its lessons are held, and only a person clears them.
- **A candidate has no hands.** Installed in quarantine it gets no tools and no network, and the judge must come from a different model family than the executor.
- **No agent can promote.** The ladder holds public keys only; a promotion needs a signature that `verifySkill` accepts from the security lead's key.
- **Reserved task types graduate only their preparation.** The act itself always needs a card.
- **Levels and thresholds** are in [learning](../plan/learning.md): G1 needs 20 shadow runs with 80% plan agreement and an 85% held-out pass rate, and so on.

Real: every box, as library code with tests, SQLite storage, real signatures and the real skill scanner. Simulated: every model call. Not built: the wiring. The `hades` command does not yet record traces, feed `GraduationManager.recordRun` from the SOP engine, or surface spot checks and held lessons in the console, so this loop runs in tests and not in the demo (HV-063 is partial). Gate P3 (HV-081), which would exercise it end to end, has not been written.
