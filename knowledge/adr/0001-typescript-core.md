# ADR 0001: TypeScript core

- Status: accepted
- Date: 2026-11-29

## Context

The survey scored three designs for the framework. The lean kernel, a small core in which everything else is a skill, an MCP server or a sidecar, won with 50 of 60 points, ahead of the company-OS design (41) and the vault-first design (40).

Most of the sources worth reusing are TypeScript or have TypeScript SDKs: the agent loop and MCP pool in opencode, the skills in superpowers, the Model Context Protocol SDK. The trusted process could have been written in Rust for better memory safety, but a TypeScript one shares schemas with the runtime, builds faster and can be reviewed by more contributors.

## Decision

- The core, including the trusted process, is TypeScript in strict mode, ESM only, on Node 22. It uses plain async code and zod. It does not use Effect or Bun, so the parts of opencode that depend on them are ported without that coupling.
- Every external input is validated with zod. The shared contracts live in `@hades/schemas`.
- Tools in other languages (Python MCP servers, Go and Rust scanners) run as separate, pinned processes. They are never linked into the core.
- The `vaultd` interface is narrow and versioned, so that a later Rust port stays possible. Whether to port is decided after the external review (HV-115).

## Consequences

- The trusted process is weaker on memory safety than a Rust one would be. The controls are a narrow interface, few dependencies inside `vaultd`, fuzzing (HV-109) and the reviews (HV-110, HV-108). This stays listed as a residual risk in the [threat model](../security/threat-model.md).
- One toolchain: `tsc`, vitest, ESLint and Prettier. The CLI is bundled into one file with esbuild.
- Node 22 is required, and so is a Node build where `node:sqlite` loads ([ADR 0004](0004-node-sqlite-and-field-encryption.md)).
- Python-based skills and packs need a sidecar with its own environment, which v0.1 does not ship.
