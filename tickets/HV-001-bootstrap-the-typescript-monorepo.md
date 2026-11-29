---
id: HV-001
title: Bootstrap the TypeScript monorepo
phase: P0
epic: foundations
area: root
status: done
priority: p0
---

## Goal

npm workspaces, strict TypeScript, vitest, ESLint, Prettier, per-package typecheck and shared scripts.

## Acceptance criteria

- [x] `npm run check` passes from a clean clone
- [x] Every package typechecks on its own (`npm run typecheck -- <pkg>`)
- [x] Cross-package imports go through `@hades/<name>` only, enforced by lint

## Progress

- 2026-11-29 done: built in the initial scaffold
