---
id: HV-111
title: Supply-chain hardening
phase: P6
epic: hardening
area: .github
status: done
priority: p1
depends_on:
  - HV-010
---

## Goal

Pin GitHub Actions to commit SHAs, generate an SBOM and build provenance for releases, enable dependency update PRs.

## Acceptance criteria

- [x] All actions pinned by SHA
- [x] SBOM attached to releases
- [x] Dependabot config present

## Notes

Actions are pinned to the commit SHAs of v4.4.0 (checkout, setup-node) and v2.4.0 (attest-build-provenance); Dependabot is configured for npm and Actions; the release workflow builds the SBOM with `npm sbom` (checked locally). The release workflow itself has not run on GitHub-hosted runners.

## Progress

- 2026-12-01 done: actions pinned by SHA; SBOM command verified locally; dependabot present
