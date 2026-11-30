# Security pack

Application security, a paper red team and the release gate, for the one department besides Legal
and QA & Audit that can veto. The scanners run as separate, pinned sidecars; this pack holds the
adapters that read their reports and the skills that decide what the findings mean.

| Part   | What                                                                                                                    |
| ------ | ----------------------------------------------------------------------------------------------------------------------- |
| Roles  | `security-engineer`                                                                                                     |
| SOPs   | `security-review` (department default, `.security-review`), `vulnerability-scan`, `web-baseline-scan` (`.web-baseline`) |
| Skills | `vulnerability-scan`, `web-baseline-scan`, `threat-model`, `release-security-review`                                    |
| Code   | `parseScannerOutput` for trivy, semgrep, gitleaks and ZAP; `SCANNER_TOOLS`; `requirePin` (in `src/scanners.ts`)         |

## Scanner adapters

`parseScannerOutput(scanner, jsonText)` reads one report into a small normalized finding: scanner,
id, severity, title, place, fixed version and a stable fingerprint. It validates with zod, refuses a
report over 8 MiB, caps the findings at 5000, strips control and bidirectional characters and sorts
the result so a re-run compares equal. It never copies a matched secret, a source line, an attack
string, a response body or an author or email from a report. A raw gitleaks report that still holds
secret values is flagged in `warnings`. Tests parse hand-written sample reports in each scanner's
shape (`test/scanners.test.ts`); nothing here ran a real scanner.

A scanner runs only at a version and digest the user pinned (`requirePin`), and the pack ships no pins:
a digest is a fact about a build someone verified. No sidecar is launched from this package.

## Active scans are reserved actions

`scan.zap-active` has the class `irreversible` in `SCANNER_TOOLS`, so the gateway needs a human-approved
card and a receipt for every call and a tainted run loses it. The Security ceiling in `@hades/org`
lists no reserved class, so no role can hold that tool: a template asking for it is refused as above
the ceiling (tested). Until the user adds `irreversible` to that ceiling an active scan cannot run at
all, which fails closed. The passive baseline scan and the other scanners write reports only.

## The veto

Security can veto a ticket; only the CEO can override, on a card that names who vetoed and why. The
skill `release-security-review` recommends a veto under written criteria; the veto itself is raised
through `VetoDesk` by the org, and no tool in the ceiling raises one. `engine.test.ts` runs the pack's
SOPs through the engine, raises a veto, checks the run stops and shows that only an approved override
card lets it continue.

## Sub-teams

AppSec is `vulnerability-scan` and `web-baseline-scan`. The red team is `threat-model`, on paper only.
Detection is the "what would be seen in the logs" part of each threat model. The Security roster in
`@hades/org` has one engineering role, so these are skills of `security-engineer`.

## Hosts

The baseline scan skill declares no hosts, so it has no network until the CEO installs a personal copy
that names the target's host.
