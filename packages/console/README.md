# @hades/console

The local approval console: a small web UI where the CEO reads approval cards exactly as the vault
restated them, approves or denies them with a presence check, confirms charters, signs off work,
looks at budgets and pulls the kill switch. Plain server-rendered HTML, one stylesheet and one
optional script, no external network asset.

Status: pre-release, no external security review. Do not describe it as production-ready.

## Public API

```ts
import { createConsoleHandler, listenConsole } from "@hades/console";

// Mount anywhere: a plain node:http request listener.
const { handler, newLaunchKey } = createConsoleHandler({ backend, allowedHosts, approvers });

// Or put it on loopback and get a launch link:
const con = await listenConsole({ backend, afterDecision, budgets });
console.log(con.launchUrl()); // http://127.0.0.1:<port>/launch?key=<single-use key>
```

`ConsoleBackend` is a structural interface (`list`, `get`, `decide`, `digest`, `killState`,
`killAll`, `resetKill`). vaultd's `ConsoleApi` and `ConsoleClient` satisfy it as they are (a type
test pins that), so this package imports no other implementation. `afterDecision(card)` is how the
company learns of a decision (the CLI wires org's `applyDecision`); `budgets()` supplies preformatted
envelope rows. Both are optional.

| Route                            | What                                                                    |
| -------------------------------- | ----------------------------------------------------------------------- |
| `GET /launch?key=`               | Spends a single-use key, sets the session cookie, redirects to `/`      |
| `GET /`, `GET /?show=decided`    | Inbox of pending cards (soonest expiry first); recently decided cards   |
| `GET /cards/<id>`                | One card: summary, facts as restated, details, decision form            |
| `POST /cards/<id>/decide`        | Approve (needs a presence proof) or deny (needs none)                   |
| `GET /budget`                    | Department envelopes for the month                                      |
| `GET /kill`, `POST /kill`        | Kill switch state; engage with a reason and a confirmation              |
| `POST /kill/reset`               | Reset the kill switch, with a presence proof                            |
| `GET /static/console.{css,js}`   | The only two static files                                               |

Charter confirmation, sign-off, budget moves and escalations are cards like any other: the vault
restated them from org's stored data, and `afterDecision` lets org apply the answer.

## Security properties, and where they are tested

All in `test/console.test.ts`, with plain HTTP requests against a real loopback listener.

| Property                                                                                              | Test group                      |
| ----------------------------------------------------------------------------------------------------- | ------------------------------- |
| CSP `default-src 'none'`, script and style from self only, no framing, no sniffing, no referrer       | headers and assets              |
| No inline script, inline style, event-handler attribute or non-relative URL in any page               | headers and assets              |
| Landmarks, skip link, labelled controls, real buttons, visible focus (static structure checks)        | headers and assets              |
| No card data without a session; launch key works once, expires, cookie is `HttpOnly; SameSite=Strict` | launch, session and host checks |
| `Host` must be the bound address (DNS rebinding); idle and absolute session limits                    | launch, session and host checks |
| Every POST needs a matching `Origin`, a same-origin Fetch Metadata value and the session's CSRF token | CSRF                            |
| An approval with no proof is refused before it reaches the vault; wrong proof leaves the card pending | approving                       |
| Approver is a closed list; five wrong proofs close the session; the secret is never echoed            | approving                       |
| Card text is data: markup, quotes, control and bidi characters render as text                         | card text is data               |
| Unexpected errors and unreachable vaults show a fixed message                                         | failures say little             |

## What is real and what is simulated

Real: the handler, sessions, CSRF, Host and Origin checks, the pages and the loopback server, all
exercised over real sockets. Simulated in these tests: the backend is an in-memory fake that checks
a passphrase the way the vault does. The wiring to vaultd's `ConsoleClient` is covered by the CLI's
tests, not here.

Not done in a real browser: keyboard use was checked by the structure of the HTML (landmarks, labels,
native controls, a `:focus-visible` rule), not by driving a browser or a screen reader, and colour
contrast was not measured.

## Decisions

- **Server-rendered, no framework.** Escaping is on by default in the template helper, so card text
  cannot become markup, and the pages work without the script.
- **`'self'` instead of nonces.** There is no inline content, so a policy of same-origin files is
  stricter than nonces or hashes and has nothing to rotate.
- **The console asks for a proof on every approval,** whatever the card says it needs. vaultd's daemon
  does the same (`requireStepUpForAll`); the console does not rely on it.
- **A closed approver list.** vaultd rate limits presence checks per name. A free text name would
  let a guesser start a new count with every request.
- **Cookie and token together.** The session cookie is `SameSite=Strict`; the CSRF token is a
  second, separate secret in the form. A launch link is spent on first use and leaves no key in the
  address bar (it redirects).

## Known gaps

- **Not mounted inside vaultd.** ADR 0002 has vaultd serve the console. vaultd's own entry point is
  outside this package and does not mount it, and the budget and charter views need org's store,
  which should not be loaded into the key-holding process. Today `hades console` (in the CLI)
  serves it from a keyless process that holds only the console endpoint. The passphrase typed in
  the browser therefore passes through that process's memory on its way to vaultd. The handler takes
  any backend, so vaultd can mount it later.
- Plain HTTP on loopback: no TLS, and the cookie is not `Secure`. A browser on the same machine,
  extension or malware can read or drive it (threat T16).
- No user directory: an approver name is a label. A card that needs a second approver cannot be
  completed by one person with one name, and vaultd cannot tell the two names apart.
- TOTP is offered, but vaultd's daemon entry does not enrol a secret yet, so it fails closed.
- Sessions live in memory and end when the console process stops. No live updates: reload the page.
- No pages for the audit log, traces, skills or taint clearing.

## Tests

```
npm run typecheck -- console
npx vitest run packages/console
npx eslint packages/console && npx prettier --check packages/console
```
