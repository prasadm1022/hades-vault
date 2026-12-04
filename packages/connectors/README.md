# @hades/connectors

The connector SDK and its conformance kit: how Hades talks to outside services (an HTTP JSON API,
mail, a calendar) without a connector ever holding a credential or opening its own connection.

Status: first public release (v3.0.0), no external security review. Do not describe it as production-ready. No
connector here has talked to a real service.

## What a connector is

A set of declared **operations**, each a read or a write, over some backend. The manifest says
what they are (`id`, `version`, `hosts`, rate limit, retry policy, and per operation: kind, action
class, description, zod input and output). `BaseConnector.call(operation, input, ctx)` then does
the same for every connector:

1. looks the operation up (an inherited name such as `constructor` is "unknown");
2. refuses a write without an **idempotency key** (8 to 128 safe characters), before anything else;
3. validates the input with zod (errors name the failing fields, never the values);
4. runs the operation on the backend, then validates the output against the declared schema;
5. returns `{ data, taint }`. Everything a connector returns is tainted (`connector:<id>` plus the
   egress response's own taint), because it came from outside the trust boundary.

Errors are `ConnectorError` with a stable `code` and fixed text. They never carry an upstream body,
a payload, a header, a handle's value or a credential.

## Public API

```ts
import {
  BaseConnector, // extend it, implement `perform`
  EgressHttp, // HTTP over the EgressPort: auth by handle, retries, rate limit, key on writes
  HttpJsonConnector, // the reference connector (an `items` API)
  paginate,
  collect, // cursor paging that stops loops and runaway listings
  RateLimiter,
  RetryPolicy,
  backoffDelay,
  parseRetryAfter,
  connectorToolSpecs, // runtime ToolSpecs for a manifest
  connectorCatalogEntries, // what vaultd's catalog needs (class, untrusted output)
  deriveIdempotencyKey, // stable key per (run, call, tool, args)
  MailReadConnector,
  MailSendConnector,
  CalendarConnector, // HV-097, over backend interfaces
  InMemoryMailbox,
  InMemoryCalendar, // the mock backends
  // the kit
  conformanceCases,
  runConformance,
  MockSandbox,
  installItemsApi,
  FakeTime,
} from "@hades/connectors";
```

### Rules the SDK enforces

- **Auth by handle only.** `HttpAuth` is `{ handle: "hv-secret://...", scheme }`. The handle goes
  into `EgressRequest.auth`; vaultd injects the value at the last hop. `EgressHttp` rejects
  `Authorization`, `Cookie`, `X-Api-Key` and similar headers set by a connector, and a bad handle
  is reported by field name without echoing it.
- **The network is the egress port.** `http.ts` is the only file that builds an egress request, and
  no production file imports a network module, an HTTP library or calls `fetch` (a test scans the
  source for that). The base URL must be plain https, its host must be in `manifest.hosts`, and
  every path is checked (no `..`, no `//`, no query or space) and re-checked against the origin.
- **Idempotency keys are mandatory for writes**, at the connector (`BaseConnector`) and again at the
  HTTP client (any method but GET and HEAD). A retry reuses the same key, which is what makes
  retrying a write after a lost reply safe.
- **Retries:** 408, 425, 429, 500, 502, 503, 504 and transport errors, exponential backoff with full
  jitter (`random() * min(maxDelayMs, baseDelayMs * 2^(n-1))`), `Retry-After` honoured up to
  `maxRetryAfterMs` and refused beyond it (no hour-long sleeps). 400, 401, 403, 404, 409, 422 are
  final and map to stable codes. Retries count against the rate limit.
- **Rate limit:** a sliding window, safe for concurrent callers.
- **Time is injected** (`ConnectorDeps`: `now`, `sleep`, `random`), so nothing waits in tests.

## The conformance kit

```ts
for (const c of conformanceCases(harness)) it(`[${c.group}] ${c.name}`, c.run);
```

A harness builds a fresh subject per case: the connector, one sample input per operation, how to
count a write's effects on the backend, and (for HTTP connectors) a `MockSandbox`. Core cases apply
to every connector: manifest, unknown operations, input refused before any effect, write refused
without a valid key, a write repeated with one key takes effect once, results match their schema and
are tainted, an aborted call does nothing, listings page through once each. HTTP cases apply to a
connector behind the egress port: credentials by handle only, the tripwire on `fetch` and sockets,
backoff sequence, attempt limit, stable error codes, `Retry-After`, a retried write reusing its key,
rate limit under concurrency, malformed and oversized answers refused, errors that repeat nothing the
service said, abort during backoff.

The suite is tested against itself: `test/mutants.test.ts` builds twelve broken variants of the
reference connector (no key on writes, its own Authorization header, a credential in the query, global
`fetch`, an undeclared host, no backoff, no rate limit, the service's text in an error, no taint,
ignores abort, no input validation, a write let through without a key) and requires the suite to fail
the right case for each.

`MockSandbox` is an HTTP service behind the `EgressPort` interface: routes with `:params`, request
recording on a fake clock, one accepted credential handle, and `failNext` faults (error status with
headers, connection dropped before or after the server processed the request, garbage bodies).
`installItemsApi` is the reference API (cursor paging, idempotent writes). `FakeTime` is virtual
time: it moves only when everything is waiting on a timer, so concurrent sleepers overlap as real
ones do.

## Email and calendar (HV-097)

`MailReadConnector` (IMAP-shaped, all `read`), `MailSendConnector` (SMTP-shaped, `messages.send`
is class **`publish`**) and `CalendarConnector` (CalDAV-shaped; `events.create` is also `publish`,
because attendees get invitations). They sit on backend interfaces; the only implementations are
`InMemoryMailbox` and `InMemoryCalendar`, which behave like correct real backends (paging, a ledger
that makes a repeated key send once, `conflict` for a reused key with another message). Sending has
no `from`, header, attachment or more than 20 recipients, and a line break in a subject or title is
refused. Mail text is bounded and stripped of control and bidi characters. Reading offers no delete,
move, flag or forward.

## What is real and what is simulated

Real and tested: everything in the SDK (retry maths with fast-check, the limiter under concurrent
callers, paging, the HTTP client's URL, header and status handling, manifest checks, base-class
ordering), the conformance suite and its mutants, the static network boundary test, the reference
connector, and the mail and calendar connectors on the in-memory backends (185 tests).

Simulated: every backend. The reference connector talks to `MockSandbox`; mail and calendar talk to
memory. No test opens a socket. `Idempotency-Key` is the Stripe-style header and `Retry-After` is
taken from the RFC: real vendors differ, and none was checked.

## Known gaps

- **No real mail or CalDAV.** IMAP and SMTP are TCP protocols and vaultd's egress is HTTP only.
  CalDAV needs `PROPFIND` and `REPORT`, which `EgressRequest.method` does not allow. A real version
  needs either a new egress capability for mail inside vaultd or a connector for an HTTP mail API
  (Gmail, Graph, JMAP). It also needs sandbox accounts. SMTP has no idempotency of its own: a real
  sender needs a durable ledger of keys (the mock's is in memory).
- **Registration is not wired.** `connectorCatalogEntries` and `connectorToolSpecs` give vaultd's
  catalog and the runtime what they need, but nothing registers a connector's tools or runs its
  code behind the gateway yet. Where connector code runs (in vaultd, or in a process that holds
  the run's token) is a decision for the CLI and vaultd owners.
- Classes are per operation, not per call: an event with no attendees is still `publish`.
- The rate limiter is per connector instance and per process. No OAuth refresh (vaultd would have to
  refresh a token behind the handle). Paging is cursor-style only.
- The tripwire covers global `fetch` and `net.Socket.connect` (so `http`, `https` and `tls`). The
  static test covers production source; neither covers `dns`, `dgram` or a native addon in a
  third-party connector. Conformance is evidence for a connector, not a sandbox for it.

## Decisions

- **Everything a connector returns is tainted,** reads and writes alike. Fail closed.
- **The class of an operation is the most dangerous thing it can do,** declared in the manifest and
  checked (`read` for reads, an external write class for writes). vaultd's catalog is built from it
  and stays authoritative.
- **The manifest declares hosts, vaultd's grant decides.** The connector refuses a request outside
  its own list, and the broker applies the grant on top.
- **Errors say nothing the caller or service said.** The price is less to debug with; the
  conformance suite checks for it.
- **A fake clock that only moves when everyone waits** rather than one that jumps on every sleep:
  the first version made concurrent requests look simultaneous and hid whether the limiter worked.

## Tests

```
npx vitest run packages/connectors
npm run typecheck -- connectors
```
