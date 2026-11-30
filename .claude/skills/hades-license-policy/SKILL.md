---
name: hades-license-policy
description: What outside code, skills and content hades-vault may copy, adapt, integrate, reimplement or only reference, and how to record provenance. Use before copying or porting anything from another repository, adding a dependency, importing a skill, adding third_party/ files, or when the license check fails.
license: MIT
version: 0.1.0
---

# License policy

hades-vault is MIT. The full policy is `knowledge/policies/license-and-reuse.md`; this is the short form. It is engineering practice, not legal advice.

## Decide the mode from the source's license

| Source license                                                                    | You may                                                                                            |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| MIT, Apache-2.0, BSD-2/3-Clause, ISC, 0BSD, CC0-1.0, Unlicense, MIT OR Apache-2.0 | `copy` or `adapt`, keeping notices                                                                 |
| GPL, AGPL, LGPL, SSPL, BUSL, non-commercial                                       | `integrate` as a separate, unmodified, pinned process, or `reimplement` clean-room, or `reference` |
| Custom, source-available, or no license found                                     | `reference` only. Without a license there is no right to copy                                      |

The five modes: `copy` (vendor nearly unchanged), `adapt` (port into our modules), `integrate` (run unmodified as a separate process), `reimplement` (clean-room), `reference` (ideas only). Name the mode in the ticket's `reuse:` field.

## Before you copy

1. Open the license that applies to the exact path you will copy. The repository's root license can differ from the file's.
2. Check it is on the allowlist in `scripts/check-license.mjs`.
3. Do not paste outside code into a chat or prompt that you will then reproduce.

## Record provenance

- Put vendored code in `third_party/<name>/` (or `packages/<pkg>/third_party/<name>/`) with the upstream `LICENSE` or `NOTICE` beside it and an `ORIGIN.json`:

```json
{
  "name": "example-lib",
  "url": "https://github.com/example/example-lib",
  "commit": "0123456789abcdef0123456789abcdef01234567",
  "license": "MIT",
  "mode": "copy"
}
```

- CI requires `name`, `url`, `commit`, `license` and `mode`, a license on the allowlist, and the upstream license file.
- Keep every copyright header. Mark Apache-2.0 files you changed.
- Adapted code stays in its package with a header comment naming the upstream project, commit and license, and the changes.
- Regenerate the notices with `node scripts/third-party-notices.mjs` and commit `THIRD_PARTY_NOTICES.md`.

## Clean-room

For copyleft or unlicensed behaviour you need: build from public standards if you can. Otherwise one session writes a behavioural spec (no code, no comments, no test data, no prompt text) in `knowledge/clean-room/<component>.md`, a reviewer checks it, and a different session implements from the spec without reading the source. Say so in the commit or pull request.

## Skills and dependencies

- Every pack skill declares a permissive `license:`; imported skills record `origin`. Never bulk-install community skills.
- New npm dependencies are MIT, Apache-2.0, BSD or ISC and need a reason. `npm run check:license` rejects copyleft-only packages.
- Datasets, model weights, fonts and images need the same check. Treat them as not allowed until you have read the terms.

## When the check fails

Read the message. It names the file and the rule: a copyleft identifier, a license text, a missing `ORIGIN.json`, a skill without a license, or a copyleft-only dependency. Fix the cause. Do not weaken the check, and do not add a license to the allowlist to make a failure pass; that is the project owner's decision.
