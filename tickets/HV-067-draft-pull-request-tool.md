---
id: HV-067
title: Draft pull request tool
phase: P2
epic: packs
area: packages/runtime
status: done
priority: p1
depends_on:
  - HV-036
  - HV-020
---

## Goal

Open draft pull requests through the egress port with a receipt; production deploys are reserved.

## Acceptance criteria

- [x] Only draft PRs can be opened without a card
- [x] Merge and deploy are reserved actions

## Notes

- Code: `packages/runtime/src/tools/draft-pr.ts` (`git.draft_pr`, exported from `@hades/runtime`); tests: `packages/runtime/test/draft-pr.test.ts` (49 tests).
- Draft only: `draft: true` is fixed in the tool, the argument schema is strict (no `draft`, `merge`, `auto_merge`, `deploy`), and a 201 whose body says `draft: false` is reported as a failure with its URL. The call is `write-external`: the gateway consumes a receipt for the exact args first, and the tool sends nothing without `ctx.receiptId`.
- Reserved: merge (`irreversible`), mark-ready (`publish`) and production deploy (`cloud-resource`) are not offered as tools; `DRAFT_PR_RESERVED` records the class a catalog must give them. Tested in the agent loop: a model that asks for `git.merge_pr` or `deploy.production` gets "not available" and the gateway never sees the call.
- The request goes only through the injected `EgressPort`, with `auth: {handle, scheme: "bearer"}`; no `Authorization` header is ever set here. `repos` is a required allowlist (fail closed), `constraints.hosts` from the gateway's decision is enforced, and the answer is reduced to number, URL, draft flag and state.
- Gap for vaultd (not mine): `defaultCatalog()` has no `git.draft_pr` entry. Until it registers `{ name: "git.draft_pr", actionClass: "write-external" }` the tool classifies as `irreversible` (a card per call, never in a tainted run), which is safe but stricter than intended. Merge and deploy need no entry: unknown tools are already `irreversible`. The egress call is a second gateway decision (`net.fetch` POST, `write-external`, one more policy receipt), and the grant needs `net.fetch` with `hosts: [api.github.com]`.
- Not run against GitHub: tests use a fake egress port and the scripted provider.

## Progress

- 2026-11-30 in-progress
- 2026-11-30 done: git.draft_pr: draft-only via egress port with receipt; merge/deploy not offered and reserved; 49 tests
