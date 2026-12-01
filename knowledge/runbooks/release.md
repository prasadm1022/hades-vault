# Release

How a release is meant to be made. **Status: planned.** No release exists, the release workflow has never run on a GitHub-hosted runner (HV-010 is partial), and the tickets that lead to the first one (HV-118 to HV-123) are still open. This page describes the process the tooling supports and lists the gaps to close first, so the first release is not the first time anyone reads the workflow.

The first release is **v0.1.0, a pre-release** (HV-122). It must say, in its notes, that it has had no external security review.

## What a release contains

The release workflow (`.github/workflows/release.yml`) runs when a tag matching `v*` is pushed, and publishes a GitHub release marked as a pre-release with:

- `hades.mjs`: the single-file bundle of the `hades` command, built by `npm run build` (esbuild, Node 22, ESM). It contains third-party code from the production dependencies.
- `hades.mjs.sha256`: its checksum, in `sha256sum` format.
- `hades.sbom.cdx.json`: a CycloneDX software bill of materials for the production dependency tree, transitive packages included (`npm sbom --omit dev`).
- A build provenance attestation for `hades.mjs`.

It is not published to npm: the root `package.json` is `private`, and the install story is "download one file".

## Before you tag

1. **The tickets.** HV-118 (documentation), HV-119 (bundle), HV-120 (end-to-end offline demo), HV-121 (pre-release audit) and the gates they depend on (P1 leaks, P2 goals and injection, P3 distilled skills) are `done`. Check `npm run tickets -- next --phase REL` and `tickets/INDEX.md`. The gates run on scripted providers, so they show the machinery works, not that any model does; say that in the notes.
2. **A clean tree on the default branch,** with the build branch merged (HV-123 covers merging and making the repository public).
3. **Everything passes:**

   ```
   npm ci
   npm run check
   node scripts/third-party-notices.mjs --check
   ```

   `npm run check` is format, lint, typecheck, tests, license, secret-literal and ticket checks. If the notices are out of date, run `node scripts/third-party-notices.mjs` and commit `THIRD_PARTY_NOTICES.md`.

4. **The pre-release audit (HV-121).** `npm run check:secrets` and `npm run check:license` look at the tree. They do not look at history, and they do not look for personal data. Also run a history secret scan with a separate, pinned tool of your choice (for example gitleaks, as a sidecar under the [reuse policy](../policies/license-and-reuse.md)), and search for local paths and personal addresses:

   ```
   git grep -n -I -E "C:\\\\Users|/home/[a-z]+/|/Users/[a-z]+/" -- . ':!node_modules'
   git grep -n -I -E "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}" -- . ':!node_modules' ':!package-lock.json'
   ```

   Read each hit. Some are fine: the `noreply` trailer, the MIT copyright line, and the addresses that third-party authors put in their own license texts, which `THIRD_PARTY_NOTICES.md` reproduces because those licenses require their notices to travel. This page contains the search patterns, so it matches itself. Do not rewrite pushed history; if something real is in history, fix forward and rotate it.

5. **Build and try the bundle from an empty directory:**

   ```
   npm run build
   mkdir -p ../release-check && cp dist/hades.mjs ../release-check/ && cd ../release-check
   node hades.mjs --help
   node hades.mjs demo
   ```

## Cut it

1. **Version.** Set `version` in the root `package.json`. The build injects it into the bundle (`hades --version`).
2. **Changelog.** In `CHANGELOG.md`, move the contents of `[Unreleased]` under `## [0.1.0] - <date>` and leave an empty `[Unreleased]` above it.
3. **Release notes.** Write `RELEASE_NOTES.md` at the repository root: what this is, that it is a **pre-release with no external security review**, what is simulated (scripted models, mock-backed connectors, replayed market data, paper trading only), the known limits from the tickets that are `partial` or blocked, how to verify the download (below), and how to report a vulnerability. The workflow reads this file with `--notes-file`; the file does not exist yet, and without it the release job fails.
4. **Commit and tag.** One short line, no body:

   ```
   git commit -m "chore: release 0.1.0"
   git tag -a v0.1.0 -m "v0.1.0"
   git push origin v0.1.0
   ```

   A maintainer pushes. In a shared agent checkout the orchestrator does; agents never push.

5. **Watch the workflow.** It runs `npm ci`, `npm run check`, `npm run build`, the SBOM step, the provenance attestation, then `gh release create` with `--prerelease`. A failure leaves no release; fix forward with a new commit and a new tag (do not move or delete a pushed tag).

## Verify what you published

In a fresh directory, with the assets downloaded:

```
sha256sum -c hades.mjs.sha256
gh attestation verify hades.mjs --repo <owner>/<repo>
node hades.mjs --help
node hades.mjs demo
```

The checksum proves the file matches what the workflow built. The attestation proves it was built by the workflow from that commit. Neither says the code is secure.

## After

- Make the repository public only when HV-123's conditions hold, and turn on, in the repository settings: private vulnerability reporting (`SECURITY.md` depends on it), secret scanning with push protection, and protection for the default branch.
- Close HV-122 and HV-123 with a note. Do not tick a box you did not check.
- If a release is bad, publish a fixed version and say in the notes which one to avoid. Do not delete or move a tag.

## Known gaps in the process

Fix these before the first tag, or say in the notes that they are open.

| Gap                                                                                                                                                                                                                                    | Where                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `RELEASE_NOTES.md` does not exist, so the release step would fail                                                                                                                                                                      | `.github/workflows/release.yml`    |
| esbuild writes the bundle's license comments to `dist/hades.mjs.LEGAL.txt` (`legalComments: "linked"`), and the workflow does not attach that file or `THIRD_PARTY_NOTICES.md`, so the license notices do not travel with the download | `scripts/build.mjs`, `release.yml` |
| The CI workflow does not run `npm run check:secrets`; the release workflow does, through `npm run check`                                                                                                                               | `.github/workflows/ci.yml`         |
| Actions are pinned by major version tag, not by commit SHA, and the release job holds `contents: write`, `id-token: write` and `attestations: write`                                                                                   | HV-111, `release.yml`              |
| macOS and Windows jobs are non-blocking and unverified; the bundle has been run only on Linux                                                                                                                                          | HV-069, `ci.yml`                   |
| No signed tags and no signature on the bundle beyond the build provenance attestation                                                                                                                                                  | process                            |
| The SBOM omits development dependencies (`--omit dev`), which is right for the bundle but does not cover the build toolchain                                                                                                           | `release.yml`                      |
| Every workspace package is at version `0.0.0` and private                                                                                                                                                                              | `package.json` files               |
| HV-119 is still `todo` although `scripts/build.mjs` and `packages/cli/test/bundle.test.ts` exist: its status needs reconciling                                                                                                         | `tickets/HV-119-*.md`              |
