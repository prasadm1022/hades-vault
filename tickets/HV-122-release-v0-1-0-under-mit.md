---
id: HV-122
title: Release v3.0.0 under MIT
phase: REL
epic: release
area: root
status: partial
priority: p0
depends_on:
  - HV-121
  - HV-120
---

## Goal

CHANGELOG, version bump, tag, GitHub release with the CLI bundle and checksums.

## Acceptance criteria

- [x] `LICENSE` is MIT
- [ ] Tag `v3.0.0` and a GitHub release exist
- [x] Release notes say it is a pre-release without an external security review

## Notes

- Done: version 0.1.0 in every `package.json` and the lockfile, `CHANGELOG.md` entry, `RELEASE_NOTES.md`, a release workflow that builds the archive (bundle, packs, licence, notices), its checksum, an SBOM and a provenance attestation, and a local tag `v3.0.0` with the same assets built by hand under `dist/`.
- Not done: the tag and a GitHub release do not exist on GitHub. The remote's `claude/build-v0.1` is still at an early commit (`64fdec6`, 2026-11-30) and more than 200 commits after it are not pushed (GitHub push protection, see HV-121). The workflow has never run on a hosted runner (HV-010). Once the push goes through, pushing the tag runs the workflow.
- The repository is already public (HV-123), so the release is visible to everyone as soon as the workflow creates it. It is a pre-release, so GitHub keeps the earlier project's `v2.0.0` release as the Latest one.

## Progress

- 2026-12-03 partial: local tag and assets; nothing published
