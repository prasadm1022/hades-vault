# Add a connector

A connector is how hades talks to an outside service (an HTTP API, mail, a calendar) without the connector ever holding a credential or opening its own connection. This runbook walks through writing one with the SDK in `@hades/connectors`. Read the package [README](../../packages/connectors/README.md) alongside it.

**Status: partly planned.** The SDK, the conformance kit, a reference HTTP connector and mock-backed mail and calendar connectors exist and are tested. **No connector has talked to a real service**, and **nothing yet registers a connector's tools or runs its code behind the gateway**. A connector you write today passes its tests against a mock and cannot yet be used by a running company.

## What the SDK enforces

- **Auth by handle only.** A connector names a secret handle (`hv-secret://...`) and a scheme. vaultd injects the value at the last network hop. A connector that sets `Authorization`, `Cookie` or `X-Api-Key` itself is rejected.
- **The network is the egress port.** `EgressHttp` is the only thing that builds a request. No production file may import a network module, an HTTP library or call `fetch`; a test scans for it. The base URL must be plain https and its host must be in the manifest's `hosts`.
- **Writes need idempotency keys,** checked at the connector and again at the HTTP client. A retry reuses the same key, which is what makes retrying a write after a lost reply safe.
- **Everything a connector returns is tainted,** reads and writes alike, because it came from outside the trust boundary.
- **Errors say nothing the service said.** A `ConnectorError` has a stable code and fixed text, never an upstream body, header or credential.
- **Time is injected,** so nothing waits in tests.

## Steps

1. **Check that egress can carry it.** vaultd's egress is HTTP(S) only. IMAP, SMTP and CalDAV (`PROPFIND`, `REPORT`) cannot go through it today, which is why mail and calendar are mock-backed. A real one needs an HTTP API (Gmail, Graph, JMAP and the like) or a new capability inside vaultd. Raise that as a question before you write code.

2. **Write the manifest.** An `id`, a `version`, `hosts`, a rate limit, a retry policy, and for each operation: its kind (read or write), its **action class**, a description, and zod schemas for input and output. The class of an operation is the most dangerous thing it can do: `read` for reads, an external write class for writes. A send or an invitation that reaches other people is `publish`, and moving money is `money`. A reserved class means every use needs a human-approved card, and a tainted run cannot use it. vaultd's catalog is built from the manifest and stays authoritative.

3. **Implement it.** Extend `BaseConnector` and implement `perform`, or configure `HttpJsonConnector` for an API shaped like the reference one. Build requests with `EgressHttp`, with auth by handle, and do not assemble URLs by hand: the client checks every path (no `..`, no `//`, no query or space) and re-checks it against the origin. Keep inputs small and bounded, and strip control and bidi characters from any text you return.

   `BaseConnector.call` does the rest in a fixed order: look the operation up, refuse a write without a valid key before anything else, validate the input, run the operation, validate the output, and return `{ data, taint }`.

4. **Keep the credential in the vault.** Store it with the secret store and bind it to the hosts it may be sent to; the connector refers to it only by handle. **Status: planned:** there is no `hades` command for storing or rotating a key (see the [CLI README](../../packages/cli/README.md)); today it is a library call from `@hades/vault`, and a second process writing the vault does not teach the running daemon's scrubber the new value, so restart vaultd afterwards. Never put a credential in a config file, a manifest or a test.

5. **Run the conformance kit.** Build a harness (a fresh connector per case, one sample input per operation, a way to count a write's effects on the backend, and a `MockSandbox` for HTTP connectors) and feed it to the kit:

   ```ts
   for (const c of conformanceCases(harness)) it(`[${c.group}] ${c.name}`, c.run);
   ```

   The core cases apply to every connector: manifest, unknown operations, input refused before any effect, a write refused without a valid key, a repeated write taking effect once, results matching their schema and tainted, an aborted call doing nothing, listings paging through once each. The HTTP cases add credentials by handle only, the tripwire on `fetch` and sockets, backoff, attempt limits, stable error codes, `Retry-After`, a retried write reusing its key, the rate limit under concurrency, malformed and oversized answers refused, and errors that repeat nothing the service said. The kit is tested against twelve deliberately broken connectors, so it fails when a rule is broken.

   ```
   npm run typecheck -- connectors
   npx vitest run packages/connectors
   npx eslint packages/connectors && npx prettier --check packages/connectors
   ```

6. **Test against a real sandbox account before you say it works.** A mock proves the SDK's rules, not that the vendor behaves like the mock. `Idempotency-Key` and `Retry-After` handling follow the common conventions and no real vendor was checked. Connectors for accounting, banks, CRM, ads and brokers are blocked on real sandbox accounts (HV-098). Say in the README what was and was not run against a real service.

7. **Register it.** **Status: planned.** `connectorCatalogEntries` and `connectorToolSpecs` produce what vaultd's catalog and the runtime need, but where connector code runs (inside vaultd, or in a process that holds the run's token) is an open decision for the CLI and vaultd owners ([open decisions](../plan/open-decisions.md)). Do not invent a registration path in your connector.

8. **Document and review.** Update the package README (what is real, what is simulated, known gaps). If the connector adds a new way to reach money, credentials or publishing, add a row to the [threat model](../security/threat-model.md). A connector that can send or publish also needs the consent and send gate (HV-103) and the Legal department's approval before real use. Ask for a review against the [security invariants](../policies/security-invariants.md).

## Gaps the SDK has today

- Classes are per operation, not per call: an event with no attendees is still `publish`.
- The rate limiter is per connector instance and per process.
- No OAuth refresh: vaultd would have to refresh a token behind the handle.
- Paging is cursor-style only.
- The static test covers production source and the runtime tripwire covers global `fetch` and sockets, but neither covers `dns`, `dgram` or a native addon in a third-party connector. Conformance is evidence for a connector, not a sandbox for it. Do not import a vendor SDK that opens its own connections.

## Do not

- Open a socket, call `fetch` or import an HTTP library.
- Put a credential, a header with auth or a token anywhere but a handle.
- Return text the upstream service sent inside an error.
- Treat connector output as trusted, or clear its taint.
- Declare a write as `read` to avoid a card.
