---
id: HV-121
title: Pre-release audit
phase: REL
epic: release
area: scripts
status: done
priority: p0
depends_on:
  - HV-118
  - HV-119
  - HV-110
---

## Goal

Scan the tree and history for secrets and personal data, run the license check and dependency review.

## Acceptance criteria

- [x] No secret, token, personal email or local path in any tracked file
- [x] License check passes
- [x] THIRD_PARTY_NOTICES.md complete
- [x] Known limitations listed in the release notes

## Notes

- `npm run audit` (`scripts/audit.mjs`, 13 tests) scans the tracked files and git history for secret-shaped literals, private terms, paths of the build machine and email addresses. It reports place and rule, never the matched text. The maintainer's private terms (an email address and a company name) are passed in the environment, so they are not written in the repository. With them, the tracked files are clean. The addresses that remain are examples (`example.*`, `.invalid`) and upstream copyright holders' own addresses in `THIRD_PARTY_NOTICES.md`; generic home names such as `/home/user/` in test fixtures are accepted as placeholders. `npm run check` now runs the tree part.
- `npm run check:license` passes, `THIRD_PARTY_NOTICES.md` is current (generated, checked), and `npm audit` reported 0 vulnerabilities over 311 packages on 2026-12-03. The known limitations are in `RELEASE_NOTES.md`.
- History is not clean. Three commits that are not pushed (`f028303`, `6911385`, `429fc89`) hold token-shaped literals in test fixtures that HEAD no longer has: two GitHub-token shapes and the Stripe documentation example key. Commit `6d88233`, which was already on the remote before this build, holds AWS example keys in a test it carried. GitHub push protection blocks the push because of `6911385`. They are documentation examples, not credentials, but they are not rewritten or allowed here: that means rewriting unpushed history or using GitHub's allow prompt, and both are the owner's call (see the final report).

## Progress

- 2026-12-03 done: tracked files audited clean; history findings recorded above
