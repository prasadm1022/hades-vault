# Reuse strategy

The survey planned to build hades-vault from the useful parts of other projects. This page records that plan, says plainly what actually happened, and sets the rules for any reuse from now on. The rules themselves are in the [license and reuse policy](../policies/license-and-reuse.md); this page is the story around them.

## What this build did

**This build wrote its code fresh and vendored nothing.** The survey planned to reuse 118 components. The code in this repository did not take them.

- There is no `third_party/` directory, so there is no `ORIGIN.json` and nothing vendored. `npm run check:license` fails on a vendored directory without provenance, and it passes.
- No tracked code or configuration file carries another project's copyright notice. Where a source file has a header at all, it says `Copyright (c) hades-vault contributors`, usually with `Written from scratch for this repository`.
- Package READMEs and tickets say so where it mattered: the secret scrubber's rules were written from vendors' public token-format documentation and no scanner's rules or tests were copied (`@hades/vault`, HV-016); the ledger is written from accounting principles with no code copied or ported (`@hades/finance`); position sizing is the standard fixed-fractional rule written from scratch (`@hades/trading`); the egress broker took only the idea of injecting a credential at the last network hop (HV-023); and the software development, R&D, executive and HR packs were written fresh and are recorded as `new` (HV-064, HV-065, HV-066).
- The direct npm dependencies are listed with their licenses in [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md), which `scripts/third-party-notices.mjs` generates. That is the only third-party code in the repository.
- Scanners such as trivy, semgrep, gitleaks and ZAP are `integrate` entries in HV-083: separate, pinned processes an operator installs. The repository holds adapters for their reports and tool specs, not their code, and ships none of them.

### What that claim is worth

- It is the account of the agents that wrote the code, plus two machine checks: no vendored directory, and no foreign copyright header. Nothing can check that no snippet resembles an upstream project. A model can reproduce what it saw in training, which is why the policy keeps clean-room implementations small, test-driven and structurally different from the upstream.
- Fresh code is **unproven code**. The survey's saving came from standing on mature projects. This build gave that up, so the agent loop, the provider mapping, the scanner and the rest have only this repository's tests behind them, and no external review.
- The tickets' `reuse:` fields were set when the tickets were written and were meant to be updated by whoever did the work. They are mixed. As of 2026-12-01, 34 tickets carry the field with 51 entries: 24 `adapt`, 10 `integrate`, 8 `new`, 4 `reference`, 3 `copy` and 2 `reimplement`. Several still show the planned mode; one ticket (HV-016) lists `copy` and `reimplement` for a component whose README says nothing was copied. Read an entry as the plan, and treat a ticket note or package README that says what happened as the record. A `copy` or `adapt` entry on a finished ticket does not mean code was taken.
- The licenses of the surveyed projects were not re-checked at copy time, because nothing was copied. If anyone does reuse one later, the policy applies in full, including reading the license of the exact path.

## What the survey planned

Of 118 planned components, the survey expected 11 to be copied as they are, 60 adapted, 23 integrated as separate tools, 12 reimplemented clean-room and 12 used as reference. It chose the mode by license, because the project ships as open source and the license of the source decides what may be done with it. Copying GPL or AGPL code would force the whole project under that license, and copying unlicensed code gives no right to redistribute it.

| Mode        | Rule                                                                                                      | Planned |
| ----------- | --------------------------------------------------------------------------------------------------------- | ------- |
| Copy        | Vendor the files nearly unchanged; MIT, Apache-2.0, BSD or ISC only; keep notices                         | 11      |
| Adapt       | Port or restructure permissive code, for example by de-coupling an agent loop from its runtime            | 60      |
| Integrate   | Run unmodified as a binary, container, package or service; the only way copyleft code is used             | 23      |
| Reimplement | Clean-room rebuild: one engineer reads the source and writes a spec; a different engineer writes the code | 12      |
| Reference   | Ideas only                                                                                                | 12      |
| **Total**   |                                                                                                           | **118** |

The 11 components the survey meant to copy directly:

| Component                                              | From                  | License           | Planned destination                        |
| ------------------------------------------------------ | --------------------- | ----------------- | ------------------------------------------ |
| Department skill library and corporate-strategy skills | headcount             | MIT               | Finance, marketing, ops and research packs |
| TDD, systematic-debugging and writing-skills skills    | superpowers           | MIT               | Dev pack and skill quality bar             |
| SEC EDGAR, FRED, network, date-window and symbol tools | TradingAgents         | Apache-2.0        | Research, finance and trading packs        |
| AWS IAM, core and billing skills; evidence rules       | agent-toolkit-for-aws | Apache-2.0        | Maintenance, ops and finance packs         |
| Default secret-detection rules                         | gitleaks              | MIT               | Vault scrubber                             |
| Skill spec validator and content hash                  | 100x-engineer-skill   | MIT               | Skill loader                               |
| CLI locator and managed stdio process                  | claudian              | MIT               | Provider layer                             |
| bandit and pip-audit CI workflows                      | mcp-proxy-for-aws     | Apache-2.0        | Project CI                                 |
| webapp-testing server helper                           | anthropics/skills     | Apache-2.0        | Dev pack                                   |
| Position-sizing logic                                  | day-trader-skill      | MIT               | Trading pack                               |
| Motion presets                                         | effectcraft           | MIT OR Apache-2.0 | Media pack                                 |

None of these was vendored: there is no `third_party/` entry for any of them. The survey's licenses are what it recorded on 2026-11-28; see the [license notes](useful-repos.md#license-notes) for why they must be re-read before any copy.

## Rules the build follows

These are the survey's rules, kept as they were written, and the policy that implements them. Every one is enforced by CI where a machine can check it, and by review where it cannot.

- **CI enforces licenses.** It fails on a vendored GPL file, a vendored directory without `ORIGIN.json`, a skill without a permissive per-skill license, and a copyleft-only dependency. Pinned copyleft tools are allowed only as separate processes (sidecars), never vendored.
- **Copyleft and unlicensed sources are rebuilt clean-room or left alone.** The survey named ARTEX, sure, maxun and BillionMail for paired clean-room work, and worldmonitor and FinceptTerminal as reference only. Where the behaviour can be built from public standards (double-entry accounting, RFC 6238 one-time codes) the implementer works from the standard and never opens the upstream code.
- **Community skills are never bulk-installed.** The survey recorded that the root license of skills-vx (MIT) does not cover its tens of thousands of individual skills, most of which declare no license of their own, and that its README acknowledges malicious entries. Each candidate needs its own declared license, a scanner pass, a signature and the quarantine tier. skills-vx is useful as a hostile corpus for the scanner.
- **Provenance is recorded.** Anything copied or adapted has an `ORIGIN.json` with the upstream URL, commit and license, and the upstream license file next to it. `scripts/third-party-notices.mjs` turns the records into `THIRD_PARTY_NOTICES.md`.
- **Open an issue first** for anything the policy does not clearly allow. The project owner decides.

## Choosing a mode

| If the source has...                                               | You may                                                                                                              | Record                                                                          |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| A license on the allowlist (MIT, Apache-2.0, BSD, ISC and similar) | Copy, adapt, integrate, reimplement or reference                                                                     | `ORIGIN.json` for copy and adapt; the exact path's license, not just the root's |
| A copyleft license (GPL, AGPL, LGPL)                               | Integrate as a separate pinned, unmodified process; reimplement clean-room; reference                                | The pin and checksum, or the clean-room spec                                    |
| No license, a custom license or source-available terms             | Reference only. Read the terms; if they grant the rights you need, ask the owner to add the license to the allowlist | A note in the ticket                                                            |
| Nothing, because you are writing it yourself                       | Write it, and say so in the ticket (`new`)                                                                           | The ticket's `reuse:` entry, updated to what you did                            |

When you finish a ticket, change its `reuse:` entries to what you actually did. That is the cheapest way to keep this page honest.
