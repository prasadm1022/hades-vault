# Build plan

The plan has eight phases and a buffer, each ending on a measurable gate, then a release. This page records the plan as written, says where the build stands, and says what the gates do and do not prove.

## How this build differs from the plan

The survey's plan assumed about five to six engineers for roughly 46 weeks (about 260 to 285 engineer-weeks): a tech lead, a security lead who holds the organisation's signing key on a hardware key, runtime and platform engineers, a learning engineer who labels test cases, and a connectors engineer, with outside counsel from week 1. **This repository was built in one autonomous pass by coding agents,** several working in one checkout, with no calendar and none of those people. So:

- The phases are kept as a **dependency order and a set of gates**, not as dates. `tickets/` has 123 tickets, each with a phase, dependencies and acceptance criteria, and `tickets/INDEX.md` is the live view.
- The week numbers survive because the code refers to them: a department's `arrivesWeek` and the trading paper clock's 30 days are in the data ([departments](departments.md)).
- **The gates run on scripted providers.** A gate suite uses scripted models, fake clocks and fake ports. It shows that the machinery does what it is meant to: a secret never reaches a log, an external write carries a receipt, a tainted run loses a reserved class, a skill moves up the ladder only when the thresholds say so. It does not show that any model does the work well, and nothing here has run against a real model.
- Things that need people outside this repository are `blocked-external`: counsel's review of provider terms, an external security review, real sandbox accounts for connectors, a licensed market-data feed, hardware keys and a named second approver. They are not scheduled, because nobody here can schedule them.
- The security lead's role (holding the signing key that promotes skills) is a role in the design. In this build no agent holds a signing key, and pack skills ship unsigned (`@hades/packs` README).

## Phases, gates and where they stand

Status is as of 2026-12-01 (commit `9be547f` and later). The last column counts tickets by status in each phase and changes every time a ticket does; `tickets/INDEX.md` is authoritative. "Weeks" are the original plan's.

| Phase                             | Weeks    | Delivers                                                                                                                 | Exit gate (selected criteria)                                                                                                                | Tickets now                                                                         |
| --------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| P0 Foundations and provider terms | 1 to 2   | Repo, license CI, schemas for org, work and traces, threat model, provider-terms table                                   | CI rejects a planted GPL file; trace schema frozen; the terms table covers Claude Code, Codex and Qoder                                      | <!--P0-->7 of 10 done; 2 partial, 1 blocked-external<!--/P0-->                      |
| P1 Trust kernel and trace capture | 3 to 7   | vaultd, gateway, egress proxy, scrubber, audit log, kill switch, agent loop, approval inbox, traces                      | 0 secrets leaked across 25 scenarios; 100% of external writes receipted; every run leaves a valid trace; counsel signs off teacher providers | <!--P1-->34 of 36 done; 2 partial<!--/P1-->                                         |
| P2 Company spine, wave 1          | 8 to 14  | Executive Office intake, charters, router, HR core, team formation, SOP engine; Software Development and R&D departments | 10 goals run from prompt to sign-off with at least 8 accepted; 0 reserved actions without the CEO's receipt across 50 injection cases        | <!--P2-->19 of 23 done; 2 partial, 1 todo, 1 blocked-external<!--/P2-->             |
| P3 Learning loop v1               | 15 to 19 | Distiller, quarantine, scanner, eval board, graduation levels                                                            | At least 3 distilled skills promoted, each as accurate and at least 20% cheaper; at least 2 task types at G1                                 | <!--P3-->11 of 12 done; 1 todo<!--/P3-->                                            |
| P4 Wave 2 departments             | 20 to 28 | Ops, Security, Finance (drafts), QA and Audit, Data, full HR; paper desk as research only                                | A 3-department goal completes; a Security veto holds unless the CEO overrides it; a balanced close pack; 14 days of clean audit-chain checks | <!--P4-->10 of 19 done; 4 partial, 2 todo, 2 blocked-external, 1 deferred<!--/P4--> |
| P5 Wave 3 departments             | 29 to 38 | Legal and Compliance first, then Marketing; the trading paper clock starts                                               | A test campaign to an opt-in list with 0 consent violations; scraping without a site-terms record refused                                    | <!--P5-->2 of 7 done; 3 partial, 1 todo, 1 deferred<!--/P5-->                       |
| P6 Hardening and optional weights | 39 to 44 | External security review and gateway audit; optional LoRA weight training                                                | No open high or critical findings; at least 1 task type at G3; a monthly dependence report                                                   | <!--P6-->0 of 8 done; 3 todo, 2 blocked-external, 3 deferred<!--/P6-->              |
| Buffer                            | 45 to 46 | Absorbs slips. Cut order: Sales and Support, then Data, then marketing campaigns                                         | none                                                                                                                                         | not ticketed                                                                        |
| P7 Gated live features            | after 46 | Live trading under the CEO's signed limits; auto-send rules                                                              | 30 clean paper days, compliance, a jurisdiction check, an external review, trade-only keys and a named second approver                       | <!--P7-->0 of 2 done; 2 blocked-external<!--/P7-->                                  |
| Release                           | n/a      | User and contributor docs, the single-file bundle, the offline demo, a pre-release audit, v0.1.0 under MIT, public repo  | See the [release runbook](../runbooks/release.md)                                                                                            | <!--REL-->0 of 6 done; 6 todo<!--/REL-->                                            |

Notes on the gates:

- **Gate suites are tickets too:** P1 is HV-046, P2 is HV-068, P3 is HV-081, P4 is HV-100 and P5 is HV-107. Some of their criteria cannot be met by this repository alone as written: "10 goals accepted by the CEO" needs a CEO, "counsel signs off" needs counsel, and "14 days of clean audit-chain checks" and a 30-day paper clock need calendar time.
- **Gate P1 is the only suite that exists so far, and it is `partial`.** It runs 52 scenarios on a scripted model. It found no secret in 48 clean scenarios and 12 of 12 external writes with a consumed receipt, and four scenarios still reproduce a leak, each recorded as a known gap that fails if it closes. See the [gate P1 report](../reports/gate-p1.md). Nothing is ticked that the suite did not show.
- **Live trading (P7) is out of scope for this repository.** HV-116 is blocked, and [ADR 0006](../adr/0006-paper-only-trading.md) says nothing here routes a live order.
- **Weight training (P6)** is optional and deferred (HV-114). So are SQLCipher (HV-112) and the Rust port evaluation (HV-115).

## The path to v0.1.0

The release tickets depend on these, in this order. This is the dependency chain in `tickets/`, not an estimate.

| Step | Ticket                                                 | Needs                                                                          |
| ---- | ------------------------------------------------------ | ------------------------------------------------------------------------------ |
| 1    | HV-046 Gate P1: leaks and receipt coverage             | The vaultd client, the agent loop, the event stream and the scrubber, all done |
| 2    | HV-068 Gate P2: goals to sign-off and injection cases  | HV-046, the CLI, the Software Development pack, run tokens and sign-off        |
| 3    | HV-081 Gate P3: distilled skills and graduation        | HV-068, the promotion ladder and graduation levels                             |
| 4    | HV-120 End-to-end offline demo                         | HV-063 (first-run experience, partial) and HV-081                              |
| 5    | HV-110 Adversarial internal security review            | The vaultd, gateway, egress and scanner tickets, all done                      |
| 6    | HV-118 Documentation and HV-119 the bundle             | HV-061, HV-062 (the approval console, partial)                                 |
| 7    | HV-121 Pre-release audit                               | HV-118, HV-119, HV-110                                                         |
| 8    | HV-122 Release v0.1.0 under MIT, then HV-123 go public | HV-121, HV-120                                                                 |

Gates P4 and P5 (HV-100, HV-107) are not on this path: the wave 2 and wave 3 departments can finish after a v0.1.0 that says what is missing. HV-108, the external security review, is also not on it. It is the largest unknown. A v0.1.0 without it says so.

## Starter pipelines

The packs deliver these. A pipeline here is a SOP definition with evidence rules, run by the SOP engine. Status is by ticket, as of the same date.

| Domain               | Pipelines                                                                                     | Where                                        |
| -------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Software development | Issue to draft PR; PR review assistant; nightly end-to-end smoke test                         | `software-development` pack (HV-064)         |
| Maintenance          | Backlog triage; security scan and fix; dependency-alert resolution                            | `maintenance` pack (HV-083, HV-084)          |
| Finance              | Monthly close pack; invoice intake as drafts; weekly cloud and AI spend review                | HV-086 close pack, HV-087 finance pack       |
| Trading              | Pre-market desk research; paper execution loop with a risk gate; daily forward-test scorecard | HV-091 to HV-093 engine; pack HV-095         |
| Marketing            | Content repurposing; a social-listening digest every 6 hours; email campaigns with A/B tests  | HV-102 to HV-104, in progress or not started |
| Research             | Company dossiers; watch-and-diff on URLs; document ingest into the vault                      | `research-development` pack (HV-065)         |
| Operations           | Weekly ops review; threshold alerts; weekly cloud-hygiene sweep                               | `ops` pack (HV-082, partial)                 |

## What `done` means here

A ticket is `done` only when every acceptance criterion is ticked and has a test or a document behind it, and `npm run check:tickets` enforces that a `done` ticket has no unticked box. Otherwise it is `partial` with the gaps written under `## Notes`. That is why many tickets are `partial`: the criterion that is not met is named, and nobody has ticked it to make the board look better. Treat the board as the source of truth and these pages as a snapshot of it ([the ticket system](../adr/0008-tickets-as-files.md)).
