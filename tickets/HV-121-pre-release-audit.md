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
- History is not clean. Two commits that are not on the remote hold token-shaped literals in test fixtures that HEAD no longer has: `6911385` (the Stripe documentation example key) and `f028303` (a GitHub-token shape). Two more are already on the remote and cannot be changed: `429fc89` (a GitHub-token shape; GitHub accepted it when it was pushed) and `6d88233`, the commit that was there before this build, which holds AWS example keys in a test it carried. GitHub push protection blocks the push because of `6911385` alone. It is the first commit after the remote branch's tip (`64fdec6`, pushed on 2026-11-30), so the 200-plus commits after it are all held back. They are documentation examples, not credentials, but they are not rewritten or allowed here: that means rewriting the unpushed commits or using GitHub's allow prompt, and both are the owner's call (see the final report).

## Progress

- 2026-12-03 done: tracked files audited clean; history findings recorded above
