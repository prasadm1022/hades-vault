# License and reuse policy

hades-vault is MIT licensed ([ADR 0003](../adr/0003-mit-license.md)). This policy says what code, skills and other material from outside the repository may enter it, how that is recorded, and what CI checks. It is engineering practice, not legal advice.

## The rule

- Only **permissive** code is copied or adapted, with its notices kept and its provenance recorded.
- **Copyleft** tools (GPL, AGPL, LGPL and similar) run as separate, unmodified, pinned processes. Their source is never vendored.
- Code with **no license**, a **custom license** or a **source-available** license is reference only. There is no right to copy it.
- Everything vendored has an `ORIGIN.json`. `npm run check:license` enforces the parts a machine can check; review enforces the rest.

## Allowlist

These SPDX identifiers are accepted for vendored code, pack skills and direct dependencies. The list is the `PERMISSIVE` set in `scripts/check-license.mjs`; change both together.

| SPDX id                                              | Notes                                                                      |
| ---------------------------------------------------- | -------------------------------------------------------------------------- |
| `MIT`, `ISC`, `BSD-2-Clause`, `BSD-3-Clause`, `0BSD` | Keep the copyright notice and license text                                 |
| `Apache-2.0`                                         | Keep `LICENSE` and `NOTICE`; mark files you changed (Apache-2.0 section 4) |
| `CC0-1.0`, `Unlicense`                               | Public-domain dedications                                                  |
| `MIT OR Apache-2.0`, `Apache-2.0 OR MIT`             | Dual license: use under either, keep the notices that sit with the code    |

Not accepted: GPL, AGPL, LGPL, SSPL, BUSL, non-commercial licenses (CC-BY-NC and similar), `custom`, `none found`, and "source-available" terms. A permissive license that is not on the list (for example MPL-2.0 or Zlib) needs the project owner's decision and a change to the list; until then treat it as not accepted.

## The five reuse modes

Every ticket that reuses outside work names the mode in its `reuse:` field. The mode follows from the source's license.

| Mode          | What it means                                                      | Source license allowed              | You must                                                                                                            |
| ------------- | ------------------------------------------------------------------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `copy`        | Vendor files nearly unchanged                                      | Allowlist only                      | Keep file headers; put the files under `third_party/`; add `ORIGIN.json` and the upstream `LICENSE` or `NOTICE`     |
| `adapt`       | Port or restructure permissive code into our own modules           | Allowlist only                      | Keep the upstream copyright in a header comment; add a provenance record (see below); say what changed              |
| `integrate`   | Run the tool unmodified as a binary, container, package or service | Any, including copyleft             | Pin the exact version and checksum; separate process; no linking, bundling or copied source; do not redistribute it |
| `reimplement` | Rebuild the behaviour from a spec, without reading the source      | Any, required for copyleft you need | Follow the clean-room procedure below                                                                               |
| `reference`   | Learn from it; write everything in your own words and structure    | Any                                 | Copy no code, prompts, distinctive text or test data                                                                |
| `new`         | No outside source                                                  | n/a                                 | Nothing                                                                                                             |

## Provenance records

Each vendored or adapted component has a directory with an `ORIGIN.json` and the upstream license file:

- `third_party/<name>/` when several packages use it, or
- `packages/<pkg>/third_party/<name>/` when one package does.

```json
{
  "name": "example-lib",
  "url": "https://github.com/example/example-lib",
  "commit": "0123456789abcdef0123456789abcdef01234567",
  "license": "MIT",
  "mode": "copy",
  "paths": ["src/slug.ts"],
  "copiedAt": "2026-11-30",
  "changes": "none"
}
```

CI requires `name`, `url`, `commit`, `license` and `mode`, a `license` on the allowlist, and an upstream `LICENSE`, `COPYING`, `LICENCE` or `NOTICE` file in the same directory. `paths`, `localPaths` (where adapted code lives), `copiedAt`, `changes` and `notes` are conventions that are not checked. `scripts/third-party-notices.mjs` reads every `ORIGIN.json` and writes `THIRD_PARTY_NOTICES.md`.

Adapted code lives in its package's `src/`, with a header comment naming the upstream project, commit and license, and a short list of changes. CI cannot detect adapted code that has no record, so reviewers ask for one whenever a ticket says `adapt` or `copy`.

## Clean-room reimplementation

Use it when the behaviour is wanted but the source cannot be copied: AGPL and GPL code, and code with no license. In this plan that covers ARTEX, sure, maxun and BillionMail.

1. **Prefer public standards.** If the behaviour can be built from standards or documentation (double-entry accounting, RFC 6238 one-time codes), the implementer works from those, writes the sources into the ticket, and never opens the upstream code. No spec author is needed.
2. **Otherwise split two roles**, held by two people or by two agent sessions that share no context:
   - The _spec author_ reads the upstream source read-only and writes a behavioural spec in `knowledge/clean-room/<component>.md`: inputs, outputs, states, invariants, error cases, worked examples in words and numbers. No code, no comments, no test data, no prompt text and no private identifiers copied. The spec's header names the upstream URL, commit and license, who wrote it (a handle or session id) and the date.
   - A _reviewer_ who is neither role reads the spec for copied expression before it is handed over.
   - The _implementer_ never reads the upstream source. They work from the spec and public documentation, write the tests from the spec, and send questions back to the spec author in writing; answers become spec amendments.
3. **Record it.** The implementing commit or pull request names the spec. If the implementer saw the upstream source by accident, stop, say so in the spec, and let a different implementer take over.

Session separation is a process control, not proof. A model can reproduce code it saw during training, so keep clean-room implementations small, driven by their own tests, and different in structure from the upstream project.

## Skills and other content

- Every skill in a pack declares a permissive per-skill `license:` in its front matter. CI checks every `SKILL.md` under `packages/packs/` and `packs/`.
- An imported skill records where it came from in `origin` (`url`, `commit`, `license`). Community skills are never bulk-installed: each candidate needs its own declared license, a scanner pass and a signature before it enters a pack. See [skill authoring](../../.claude/skills/hades-skill-authoring/SKILL.md).
- Prompts, documents, datasets, images, fonts and model weights follow the same rule. Datasets and weights often carry non-commercial or use-based terms; treat them as not accepted until someone has read the terms.
- Test fixtures are synthetic or hand-written. Do not commit recorded third-party responses that may hold secrets or personal data.
- Provider terms are a separate question from licenses. See [provider terms](provider-terms.md).

## Dependencies

- New npm dependencies are MIT, Apache-2.0, BSD or ISC, and need a reason in the pull request. Install them through the workspace that uses them.
- `npm run check:license` scans installed packages and fails on a copyleft-only license (a package that offers an MIT or Apache alternative passes).
- `scripts/third-party-notices.mjs` lists direct dependencies and vendored code in `THIRD_PARTY_NOTICES.md`. The release workflow attaches a CycloneDX SBOM of production dependencies, which covers the transitive ones.

## What CI checks

`scripts/check-license.mjs`, run by `npm run check:license` and by CI, fails on:

1. A copyleft `SPDX-License-Identifier` in any file outside the prose areas (`knowledge/`, `tickets/`, `docs/`, `.claude/`, `README.md`, `CONTRIBUTING.md`).
2. A file named `LICENSE`, `COPYING` or `LICENCE` that contains GPL, AGPL or LGPL text.
3. A pack `SKILL.md` without a permissive `license:`.
4. A `third_party/<name>` directory without a valid `ORIGIN.json`, with a license off the allowlist, or without an upstream license file.
5. An installed dependency whose license is copyleft-only.

`scripts/check-license.test.mjs` plants a GPL file, GPL license text and a vendored directory without provenance, and expects each to fail. The script is the source of truth; this list is as of the date of writing.

CI does not check: adapted code without a record, the clean-room procedure, sidecar pinning, or the licenses of datasets and weights. Those are review items.

## Sidecars

A sidecar is an integrated tool: a scanner, a converter, a model server. It is not vendored and not part of a release. Each pack that uses one declares the exact version or commit, the source URL, the license and a checksum, and the operator installs it. The declaration format is set by the first pack that needs one (HV-083). Until then the project ships no sidecar.

## Releases

Every release carries the root `LICENSE` (MIT) and `THIRD_PARTY_NOTICES.md`. The single-file bundle includes third-party code, so its license comments travel with it; see the [release runbook](../runbooks/release.md).

## Exceptions and questions

Open an issue before reusing anything this policy does not clearly allow. The project owner decides, and the decision is recorded here or in an ADR.
