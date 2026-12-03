---
id: HV-118
title: User and contributor documentation
phase: REL
epic: release
area: docs
status: done
priority: p0
depends_on:
  - HV-061
  - HV-062
---

## Goal

Quickstart, concepts, CLI reference, architecture overview, how to write a pack, how to write a connector.

## Acceptance criteria

- [x] A new user can run `hades init` and `hades demo` from the README alone
- [x] Every command documented
- [x] Docs say what is simulated and what is not

## Notes

- `README.md` has a quick start for `hades demo` and for a real vault (`init`, `vault start`, `goal`, `inbox`, `approve`, `status`, `vault stop`); `docs/` has the quickstart, concepts, a reference with a section for each of the 21 `hades` commands, how to write a pack and a connector, and `simulated-vs-real.md`. Links were checked by script and `hades demo` was run from the built bundle.
- Not tested: a person who has never seen the repository following the README. `hades packs` and `hades schedule` read the packs from `dist/packs` beside the bundle (the build copies them); a `hades.mjs` copied away alone has none, which the docs say.

## Progress

- 2026-12-03 done
