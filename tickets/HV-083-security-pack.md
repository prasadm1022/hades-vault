---
id: HV-083
title: Security pack
phase: P4
epic: packs
area: packages/packs
status: done
priority: p1
depends_on:
  - HV-064
  - HV-057
reuse:
  - mode: integrate
    source: trivy
  - mode: integrate
    source: semgrep
  - mode: integrate
    source: gitleaks
  - mode: integrate
    source: zaproxy
  - mode: new
---

## Goal

AppSec, red team and detection teams with veto power; scanners run as pinned sidecars through adapters.

## Acceptance criteria

- [x] Scanner adapters parse sample outputs in tests
- [x] Active scans are reserved actions
- [x] Veto blocks a release until the user overrides

## Notes

Trivy, semgrep, gitleaks and ZAP stay `integrate`: separate pinned processes, no code from them in this repository. codex-security was not read, so that entry is `new`.

- Adapters: `src/scanners.ts` parses each scanner's JSON report into one small finding shape (zod, size and count caps, control and bidirectional characters removed, stable fingerprints). It never copies matched secrets, source lines, attack strings, response bodies, authors or emails, and flags a raw gitleaks report that still holds secret values. Tests (`test/scanners.test.ts`) parse hand-written sample reports in each scanner's shape and cover bad input and a property test; no real scanner was run.
- Pinned sidecars: `requirePin` refuses a scanner with no pinned version and digest. The pack ships no pins and nothing here launches a sidecar; the runtime must call `requirePin` before it does.
- Active scans: `scan.zap-active` has class `irreversible` in `SCANNER_TOOLS`, and a role asking for it is refused as above the Security ceiling (tested). The ceiling in `@hades/org` has no reserved class, so no active scan can run until the user adds `irreversible` there with approval; it fails closed meanwhile. Needed from org if active scans are wanted: a `scan.zap-active` grant with `irreversible` in the Security ceiling and `approvalRequired`.
- Veto: `engine.test.ts` runs each Security SOP through the real engine, raises a veto, shows no stage runs while it stands and that only an approved override card lets the run finish. No tool in the ceiling raises a veto; `VetoDesk` is called by the org.
- Sub-teams (AppSec, red team on paper, detection) are skills of `security-engineer`, because the roster has one engineering role. Tools `scan.*` and `scan.report` are named inside the ceiling; the runtime has to register them. Scripted tests only.

## Progress

- 2026-11-30 done: Security pack: scanner adapters, passive scans, veto test; active scan reserved
