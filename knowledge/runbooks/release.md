# Release

How a release is made. **Status: `main` carries the v3.0.0 content; the release itself is published by a maintainer pushing the tag** (see [Cut it](#cut-it)). The release workflow has never run on a GitHub-hosted runner (HV-010 is partial), and a push from the agent checkout is blocked because it holds no credential. This page describes the process the tooling supports and lists the gaps that are still open.

The first release is **v3.0.0** (HV-122). It must say, in its notes, that it has had no external security review.

## What a release contains

The release workflow (`.github/workflows/release.yml`) runs when a tag matching `v*` is pushed, and publishes a GitHub release with:

- `hades-<tag>.tar.gz` and its `.sha256`: the bundle, the department packs it reads from a `packs` folder beside itself, `LICENSE`, `THIRD_PARTY_NOTICES.md` and the bundle's license comments (`hades.mjs.LEGAL.txt`). This is the one to download: `hades.mjs` alone has no packs, so `hades packs` and `hades schedule` have nothing to read.
- `hades.mjs` and `hades.mjs.sha256`: the single-file bundle of the `hades` command, built by `npm run build` (esbuild, Node 22, ESM). It contains third-party code from the production dependencies.
- `hades.sbom.cdx.json`: a CycloneDX software bill of materials for the production dependency tree, transitive packages included (`npm sbom --omit dev`).
- `THIRD_PARTY_NOTICES.md` and `LICENSE`.
- A build provenance attestation for the archive and for `hades.mjs`.

It is not published to npm: the root `package.json` is `private`, and the install story is "download one file".

## Before you tag

1. **The tickets.** HV-118 (documentation), HV-119 (bundle), HV-120 (end-to-end offline demo), HV-121 (pre-release audit) and the gates they depend on (P1 leaks, P2 goals and injection, P3 distilled skills) are `done`. Check `npm run tickets -- next --phase REL` and `tickets/INDEX.md`. The gates run on scripted providers, so they show the machinery works, not that any model does; say that in the notes.
2. **A clean tree on the default branch,** with the build branch merged (HV-123 covers merging and the repository settings). The repository was already public before this work began, so there is no visibility switch: every pushed commit is visible at once, and what visitors see changes when `main` moves.
3. **Everything passes:**

   ```
   npm ci
   npm run check
   node scripts/third-party-notices.mjs --check
   ```

   `npm run check` is format, lint, typecheck, tests, license, secret-literal, notices, audit (tree) and ticket checks. If the notices are out of date, run `node scripts/third-party-notices.mjs` and commit `THIRD_PARTY_NOTICES.md`. Run the suite once with the clock moved ahead too (a shim that adds an offset to `Date.now()` and `new Date()` through `NODE_OPTIONS=--require`): a test that mixes a fixed date with the real clock passes today and fails the day a time-to-live runs out, as 25 CLI tests did on 2026-12-03. The runs 400 days and 3650 days ahead both passed on 2026-12-03.

4. **The pre-release audit (HV-121).** `npm run audit` scans the tracked files and every commit in history for secret-shaped literals, private terms, paths of the build machine and stray email addresses, and prints where and which rule, never the text. Give it the terms that must not be public in the environment, so they are not written in the repository: `HADES_AUDIT_PRIVATE="you@example.org,your-company" npm run audit`. Fetch the remote's branches first (`git fetch origin '+refs/heads/*:refs/remotes/origin/*'`), or it counts commits that are already pushed as not pushed. `npm run check` runs only the tree part. A history finding in a commit that is already on the remote cannot be changed: do not rewrite pushed history; fix forward and rotate anything real. A finding in a commit that is not pushed blocks GitHub's push protection; what to do about it is the owner's decision. A pattern match is not a proof: for a second opinion run a separate, pinned history scanner (for example gitleaks, as a sidecar under the [reuse policy](../policies/license-and-reuse.md)).

   Some addresses are fine: the `noreply` trailer, the MIT copyright line, and the addresses that third-party authors put in their own license texts, which `THIRD_PARTY_NOTICES.md` reproduces because those licenses require their notices to travel.

5. **Build, package and try it from an empty directory** (the workflow's Package step, by hand):

   ```
   npm run build
   pkg=hades-v3.0.0
   mkdir -p dist/pkg/$pkg && cp dist/hades.mjs dist/hades.mjs.LEGAL.txt LICENSE THIRD_PARTY_NOTICES.md dist/pkg/$pkg/
   cp -r dist/packs dist/pkg/$pkg/packs
   tar -C dist/pkg -czf dist/$pkg.tar.gz $pkg
   mkdir -p ../release-check && tar -xzf dist/$pkg.tar.gz -C ../release-check && cd ../release-check/$pkg
   node hades.mjs --help
   node hades.mjs packs list
   node hades.mjs demo
   ```

## Cut it

1. **Version.** Set `version` (line 3) to the same value in the root `package.json` and in every `packages/*/package.json`, then run `npm install --package-lock-only` so the lockfile follows. The build injects the root version into the bundle (`hades --version`).
2. **Changelog.** In `CHANGELOG.md`, move the contents of `[Unreleased]` under `## [3.0.0] - <date>` and leave an empty `[Unreleased]` above it.
3. **Release notes.** Write `RELEASE_NOTES.md` at the repository root: what this is, that it has had **no external security review**, what is simulated (scripted models, mock-backed connectors, replayed market data, paper trading only), the known limits from the tickets that are `partial` or blocked, how to verify the download (below), and how to report a vulnerability. The workflow reads this file with `--notes-file`; without it the release job fails.
4. **Commit and tag.** One short line, no body:

   ```
   git commit -m "chore: release 3.0.0"
   git tag -a v3.0.0 -m "v3.0.0"
   git push origin v3.0.0
   ```

   A maintainer pushes. In a shared agent checkout the orchestrator does; agents never push.

5. **Watch the workflow.** It runs `npm ci`, `npm run check`, `npm run build`, the Package step, the SBOM step, the provenance attestation, then `gh release create`. A failure leaves no release; fix forward with a new commit and a new tag (do not move or delete a pushed tag that has carried a download).

## The one tag that was re-pointed

`v3.0.0` was first pushed on 2026-12-03, pointing at `2e97c10`, and published as a pre-release with **no assets**. Nothing was ever downloadable from it. On 2026-12-04 the release object was deleted and the tag was re-pointed to the release commit, so the first official release ships the code and documentation it describes.

The rule is unchanged from here: a tag that has carried an artifact is never moved or deleted, and a bad release is fixed forward with a new version. Move a tag only when it has never carried a download and the replacement is recorded in `CHANGELOG.md`.

## Verify what you published

In a fresh directory, with the assets downloaded:

```
sha256sum -c hades-v3.0.0.tar.gz.sha256
gh attestation verify hades-v3.0.0.tar.gz --repo <owner>/<repo>
tar -xzf hades-v3.0.0.tar.gz && cd hades-v3.0.0
node hades.mjs --help
node hades.mjs demo
```

The checksum proves the file matches what the workflow built. The attestation proves it was built by the workflow from that commit. Neither says the code is secure.

## After

- The repository is already public. Turn on, in the repository settings: private vulnerability reporting (`SECURITY.md` depends on it), secret scanning with push protection, and protection for the default branch. Once v3.0.0 publishes it becomes GitHub's Latest release; the earlier project's `v2.0.0` tag and release stay where they are.
- Close HV-122 and HV-123 with a note. Do not tick a box you did not check.
- If a release is bad, publish a fixed version and say in the notes which one to avoid. Do not delete or move a tag.

## Known gaps in the process

Fix these before the first tag, or say in the notes that they are open.

| Gap                                                                                                                                                                       | Where                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| The workflow, including the Package step and the packs beside the bundle, has never run on a runner; the shell steps and `bundle.test.ts` were run only on Linux, by hand | HV-010, `release.yml`              |
| The standalone `hades.mjs` asset does not carry its license comments (`hades.mjs.LEGAL.txt`); they are in the archive, and `THIRD_PARTY_NOTICES.md` is attached beside it | `scripts/build.mjs`, `release.yml` |
| The CI workflow runs the tree audit (`npm run check:audit`); the history scan needs the remote's branches and private terms, so it is manual                              | `.github/workflows/ci.yml`         |
| The release job holds `contents: write`, `id-token: write` and `attestations: write`; actions are pinned by commit SHA but nobody has reviewed them                       | HV-111, `release.yml`              |
| macOS and Windows jobs are non-blocking and unverified; the bundle has been run only on Linux                                                                             | HV-069, `ci.yml`                   |
| No signed tags and no signature on the bundle beyond the build provenance attestation                                                                                     | process                            |
| The SBOM omits development dependencies (`--omit dev`), which is right for the bundle but does not cover the build toolchain                                              | `release.yml`                      |
| Every workspace package is `private`; nothing is published to npm                                                                                                         | `package.json` files               |
