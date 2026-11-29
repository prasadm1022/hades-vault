---
id: HV-119
title: Single-file CLI bundle
phase: REL
epic: release
area: scripts
status: todo
priority: p0
depends_on:
  - HV-061
---

## Goal

esbuild bundle of the CLI into `dist/hades.mjs`.

## Acceptance criteria

- [ ] `node dist/hades.mjs --help` works from a clean directory
- [ ] Bundle excludes tests and dev dependencies
