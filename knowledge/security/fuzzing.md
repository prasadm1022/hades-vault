# Fuzzing and property tests (HV-109)

Status: partial. Property-based tests with [fast-check](https://github.com/dubzzz/fast-check) now run
against the surfaces an attacker can reach. They are not a review (HV-108 still needs a person), they
are not coverage-guided, and they run on in-memory fakes and loopback sockets only: no network, no real
CLI. One bug was found and fixed; the rest of the runs found nothing. The longer run exists but no
scheduled job runs it.

## How to run

```
npx vitest run packages/vaultd/test/fuzz packages/vault/test/fuzz packages/runtime/test/fuzz packages/skills/test/fuzz
HV_FUZZ_RUNS=20000 npx vitest run <the same paths>                  # more cases per property
HV_FUZZ_SEED=4242 HV_FUZZ_RUNS=20000 npx vitest run <the same paths>  # another seed
```

- `npm test` runs every suite with a **fixed seed** and a small number of cases: about four seconds of
  wall time. The seed of a property is an FNV-1a hash of its name (`fuzzSeed("routes/json")` in
  `test/fuzz-kit.ts`), so the same cases run on every machine.
- `HV_FUZZ_RUNS=N` raises the cases per property to about N, weighted by how expensive one case is (an
  HTTP request counts 10, a scrub of a megabyte 100), so a long run spends comparable time on each suite.
  `HV_FUZZ_SEED=S` replaces every seed. A failing property prints its seed and the shrunk counterexample;
  run it again with that seed, then turn the case into a plain regression test.
- Each of the four packages has its own copy of `fuzz-kit.ts` (a test helper, 60 lines), because a test
  may not import another package's tests.
- Long runs made by hand for this ticket, all four packages, green after the fix below: seed 4242 with
  20000 (52 s) and seed 99991 with 30000 (70 s).
- Not done: a scheduled (nightly) job. It needs a workflow file, which is root configuration. A job that
  prints a random `HV_FUZZ_SEED` and runs the line above with 20000 would do.

## What is covered

| Suite                                      | Thrown at                                                                                                                                                                                                                                                                                                                                                                                        | Properties (oracle)                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vaultd/test/fuzz-routes.test.ts`          | Every route of both listeners, on real sockets: random JSON, envelopes with the right keys and hostile values, arbitrary bytes (invalid UTF-8, BOM, NUL, truncated), duplicate keys, `__proto__`, depth 5000 to 100000, 20000 keys, bodies at and over the limit, odd methods, paths and content types, raw sockets (smuggling, bad lengths) and, over TCP, bearer, Host and Origin combinations | Status in a fixed set and a typed error code, never 5xx; every route answers 415 to a wrong content type and 405 to a wrong method; replies within 8 s; `/v1/health` still answers; `Object.prototype` unchanged; over TCP only the exact credentials get an answer (a coverage check shows the cases were not one refusal) |
| `vaultd/test/fuzz-tokens.test.ts` (tokens) | A valid token edited (flip, cut, insert, splice with another valid token, reorder segments, case, padding, 1 MB), arbitrary values                                                                                                                                                                                                                                                               | Verifies only as one of the two exact strings issued; always a typed error otherwise; through the gateway a denial, never an allow                                                                                                                                                                                          |
| (narrowing)                                | Random layers of grants (tools, classes, roots, hosts, call caps), probes with paths and hosts, hostile grants                                                                                                                                                                                                                                                                                   | The intersection allows only what every layer allows; adding a layer never widens; order of layers does not matter; idempotent; one layer is itself; the cap is the smaller; hostile input is a `VaultdError`                                                                                                               |
| (receipts and `hashArgs`)                  | Random wrong attempts, forged fields, parallel attempts, expiry, a random order of attempts over many receipts, JSON-equal arguments in other key orders, non-JSON values                                                                                                                                                                                                                        | Wrong attempts burn nothing; right one wins exactly once; a changed field is refused; one winner under a race; a model of the book agrees; `hashArgs` is key-order and round-trip stable and refuses NaN, bigint, functions, cycles                                                                                         |
| (cards)                                    | Random cards through the runtime's port, approved by a person                                                                                                                                                                                                                                                                                                                                    | None can be redeemed into a receipt, for any caller or token (decision cards are never receipts)                                                                                                                                                                                                                            |
| `vaultd/test/fuzz-egress.test.ts`          | Every IPv4 and IPv6 address near and in the blocked ranges, in 15 spellings (decimal, octal, hex, short forms, 32-bit integer, trailing dot, ideographic stops, full-width digits, mapped forms), with userinfo, ports, paths; DNS answers mixed public and private; redirects; arbitrary strings                                                                                                | `classifyAddress` agrees with Node's `BlockList` over the IANA ranges, and `parseIPv6` with the generator; the address check is what stops a private host even when the grant names it; nothing off the allowlist or private reaches the transport; every redirect hop is judged again                                      |
| `vault/test/fuzz-scrubber.test.ts`         | Random text, secrets in raw, base64, base64url, hex, URL and JSON forms split by whitespace or invisible characters, marker lookalikes, 1 MB of the shapes that tempt a scanner (every rule's keyword, prefixes, headers, separators)                                                                                                                                                            | No held value survives; scrubbing twice is scrubbing once; markers the scrubber writes are barriers; no throw; each megabyte under 4 s; `sanitize` handles cycles                                                                                                                                                           |
| `runtime/test/fuzz-path.test.ts`           | Random path strings and walks through a workspace with links in, out, up, to `/`, chains, loops, dangling, a prefix sibling, NFD names, 300-character names                                                                                                                                                                                                                                      | What the guard allows is inside the real root by `realpath`; refusals are `PathDeniedError`; a file opened through it is never the outside one; the known ways out are refused in every spelling; roots that are not directories are refused                                                                                |
| `skills/test/fuzz-skills.test.ts`          | Random SKILL.md text and front matter, YAML bombs, 5 MB inputs, manifests with hostile descriptions, the hostile corpus wrapped in noise, random file sets, megabytes of tempting text                                                                                                                                                                                                           | A manifest or a `SkillError`, in time; a manifest written reads back unchanged (no front-matter injection); a hostile sample is still flagged for its rule at its severity; the scanner never throws and stays capped and fast                                                                                              |

## Found

- **A lookalike marker carried a value through the scrubber** (`fuzz-scrubber.test.ts`, seed 4242, found
  after 11,747 cases; internal review F14). Any `[REDACTED:` + lower-case letters, digits and hyphens +
  `]` was treated as a marker the scrubber had written, and left alone. A held value in that shape (a hex
  token, a UUID, a lower-case password up to 48 characters), or the hex spelling of any held value,
  survived when wrapped in one. Fixed in `packages/vault/src/scrubber.ts`: only markers with an id the
  scrubber writes (rule ids, `vault-secret`, `unscrubbable`, `too-deep`) are barriers. Regression test:
  `packages/vault/test/scrubber-lookalike.test.ts` (three of its six tests fail without the fix).
  Reachability is narrow: the text has to come from something that already holds the value.

## Observed, not changed

These were settled by the properties and are the design, but they are easy to misread:

- A network call needs a grant that names hosts (`requireHosts`). That is a gate of the gateway, not a
  permission, so it is not monotone under narrowing: intersecting an unconstrained layer with one that
  names hosts makes a call allowable that the unconstrained layer alone refused. Soundness is judged
  without the gate; `fuzz-tokens.test.ts` pins the gate on its own.
- A receipt's `usedAt` is not signed: vaultd reads it from its own record, never from the copy it is shown.
- `hashArgs` treats `undefined` members as absent and `undefined` array items as `null`, and, in process,
  `Date`, `Map` and `Set` values as `{}` (`canonicalJson` in `@hades/schemas`; its header says it rejects
  more than it does). Nothing reaches vaultd that way over a socket, because JSON cannot carry them.
- On POSIX a backslash is part of a file name, so `link-out\secret.txt` is one new name inside the root,
  and goes nowhere. The guard also refuses a name over 255 bytes and any step through a file.

## Not covered

- The console's HTTP handler (`packages/console`), CLI argument parsing, the intake MCP server and the
  coding-agent adapters, the SOP engine, learning and memory parsers, connectors, the MCP pool.
- In the vault: blobs and atomic writes, the audit log's truncation and checkpoints, keystore and
  recovery-key parsing. In skills: signing, the registry, quarantine.
- The path guard's check-then-open race: a directory swapped for a link between the check and the open
  (the container sandbox is the answer; the README says so).
- Anything coverage-guided, anything that mutates real captured traffic, HTTP/2, Windows, and a real
  system resolver or transport (the egress suites use fakes).
- The time bounds are absolute (4 s a megabyte, 8 s a request): they catch backtracking and quadratic
  scans, they do not prove a complexity class, and a very slow machine could trip them.
- The evasion property only wraps known hostile skills in noise; it cannot find a new evasion.
