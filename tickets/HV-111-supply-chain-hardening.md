---
id: HV-111
title: Supply-chain hardening
phase: P6
epic: hardening
area: .github
status: todo
priority: p1
depends_on:
  - HV-010
---

## Goal

Pin GitHub Actions to commit SHAs, generate an SBOM and build provenance for releases, enable dependency update PRs.

## Acceptance criteria

- [ ] All actions pinned by SHA
- [ ] SBOM attached to releases
- [ ] Dependabot config present
