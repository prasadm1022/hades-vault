---
id: HV-119
title: Single-file CLI bundle
phase: REL
epic: release
area: scripts
status: done
priority: p0
depends_on:
  - HV-061
---

## Goal

esbuild bundle of the CLI into `dist/hades.mjs`.

## Acceptance criteria

- [x] `node dist/hades.mjs --help` works from a clean directory
- [x] Bundle excludes tests and dev dependencies

## Notes

`npm run build` writes `dist/hades.mjs` (about 2.4 MB, one file) and its sha256; no vitest or fast-check in the bundle; `--help` runs from an empty directory.

## Progress

- 2026-12-01 done: bundle builds, excludes dev deps, --help works from a clean directory
