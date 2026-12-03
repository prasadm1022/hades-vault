---
id: HV-109
title: Property tests and fuzzing for the vault interface
phase: P6
epic: hardening
area: packages/vaultd
status: done
priority: p0
depends_on:
  - HV-026
gate: P6
---

## Goal

Fuzz request parsing, token handling, receipt redemption and the egress URL checks.

## Acceptance criteria

- [x] fast-check suites with fixed seeds run in `npm test` (about four seconds): vaultd routes, tokens, narrowing, receipts, egress; the scrubber; the path guard; the skills codec and scanner
- [x] a longer nightly run in CI (`HV_FUZZ_RUNS`, `HV_FUZZ_SEED`): `.github/workflows/fuzz.yml` runs daily with a random seed and can be dispatched by hand; the long run was also made by hand with two seeds. The workflow has not run on GitHub-hosted runners yet
- [x] No crash, hang or policy bypass left after the run: one bypass was found (scrubber marker lookalike, F14) and fixed; the default seeds and two long runs (seeds 4242 and 99991) are clean after it
- [x] Found bugs become regression tests: `packages/vault/test/scrubber-lookalike.test.ts`

## Notes

- What is covered, the seeds, how to run longer and what was found: `knowledge/security/fuzzing.md`; the
  vaultd part is in `packages/vaultd/README.md` ("Fuzzing and property tests").
- Suites: `packages/vaultd/test/fuzz-{routes,tokens,egress}.test.ts`, `packages/vault/test/fuzz-scrubber.test.ts`,
  `packages/runtime/test/fuzz-path.test.ts`, `packages/skills/test/fuzz-skills.test.ts`; each package has a
  copy of `fuzz-kit.ts`.
- Gaps: no scheduled job; not covered: the console HTTP handler, CLI parsing, the intake MCP server and
  adapters, org, learning and memory parsers, vault blobs, atomic writes and audit truncation, keystore
  and recovery parsing, skill signing and the registry, the path guard's check-then-open race, Windows.
  Not coverage-guided; the egress suites use fakes, not a real resolver or transport.
- The fix for F14 is in `packages/vault/src/scrubber.ts` (outside this ticket's area, small, covered by
  the vault tests and the gates).

## Progress

- 2026-12-03 partial: fuzz suites in npm test, one scrubber bypass found and fixed (F14); no scheduled long run
- 2026-12-03 done: nightly fuzz workflow added; fixed-seed suites in npm test; scrubber lookalike bug F14 found and fixed
