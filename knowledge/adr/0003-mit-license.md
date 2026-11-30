# ADR 0003: MIT license

- Status: accepted
- Date: 2026-11-29

## Context

The survey and plan assumed the project would ship under Apache-2.0. The reasons were its explicit patent grant and the fact that 45 of the 94 surveyed repositories are Apache-2.0. The project owner chose MIT instead: it is shorter, widely understood and has no patent clause to negotiate.

The reuse plan depends on bringing in code from MIT, Apache-2.0, BSD and ISC projects, so the choice has to say how those licenses combine with MIT. This is engineering practice and not legal advice.

## Decision

- All original code and documentation in this repository is MIT. The root `LICENSE` is MIT, and every package declares `"license": "MIT"`.
- Third-party files keep their own licenses. Vendored or adapted Apache-2.0 files keep their license text, any `NOTICE` file and their per-file headers, and modified files are marked as changed. MIT, BSD and ISC code keeps its copyright notice. Nothing is relicensed.
- The allowlist of permissive licenses is unchanged: MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, CC0-1.0, Unlicense, and the dual `MIT OR Apache-2.0` forms.
- Copyleft code is never vendored. It runs as a separate, unmodified, pinned process, or it is rebuilt clean-room, or it is reference only.
- Contributions are accepted under MIT on the same terms as the rest of the project (inbound equals outbound). There is no contributor license agreement.
- `scripts/check-license.mjs` enforces the mechanical rules in CI, and `scripts/third-party-notices.mjs` writes `THIRD_PARTY_NOTICES.md`. See [license and reuse](../policies/license-and-reuse.md).

## Consequences

- The project gives no express patent grant for its own code. Apache-2.0 would have. Users who need one should know that.
- Anyone redistributing hades-vault also redistributes the Apache-2.0 parts under that license, with its notice obligations. The notices file and the kept headers exist for that reason.
- Statements in the original plan that the project "ships as Apache-2.0" are superseded by this ADR.
- If an Apache-2.0 component is copied, its `NOTICE` content must be carried into the distribution. Review checks it, and the release runbook includes the notices file.
