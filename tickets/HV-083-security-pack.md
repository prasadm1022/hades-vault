---
id: HV-083
title: Security pack
phase: P4
epic: packs
area: packages/packs
status: todo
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
  - mode: adapt
    source: codex-security
---

## Goal

AppSec, red team and detection teams with veto power; scanners run as pinned sidecars through adapters.

## Acceptance criteria

- [ ] Scanner adapters parse sample outputs in tests
- [ ] Active scans are reserved actions
- [ ] Veto blocks a release until the user overrides
