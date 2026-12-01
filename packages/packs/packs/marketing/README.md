# Marketing pack

Content, social listening and email campaigns, as drafts and requests. The marketer writes and
prepares; a person decides. Nothing here publishes or sends on its own.

| Part   | What                                                                                                                                                  |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Roles  | `marketer` (the roster's only marketing role; the three jobs below are its skills)                                                                    |
| SOPs   | `content-publish` (department default, `.content`), `email-campaign` (`.campaign`, with an A/B test), `social-listening-digest` (`.listening-digest`) |
| Skills | `content-writing`, `social-listening`, `publish-request`, `email-campaign`                                                                            |

## Every publish is class `publish` and needs a card

- The marketing ceiling (`packages/org/src/departments.ts`) has `publish.*` with `read` and `publish`, and lists `publish` in `approvalRequired`. This pack does not change it.
- Only three tools hold the class, and only with that class: `publish.social.post`, `publish.blog.post` and `publish.email.send`. Reading tools (`publish.social.search`, `publish.email.stats`) are `read`. A test checks both lists.
- Holding the class only makes the request possible. Each call still stops at the gateway for a human-approved card and a single-use receipt bound to the exact tool and arguments (security invariant 4). The SOPs' `deliver` stages say so, and the engine test shows a run that stops for a card does not complete until a person approves it.
- Posts are approved one by one. No channel policy exists, so there is no batch approval and no standing permission. A channel policy could only make a card easier to read; it could never remove the card.
- Reading mentions marks a run as tainted, and a tainted run loses reserved classes. That is why the listening digest can never publish or send, and why a reply worth making becomes a separate content ticket.

## Legal approval before any send or publish

The department's guardrail is "every send or publish needs legal sign-off and your approval". The
`content-publish` and `email-campaign` SOPs require, at `review` (the gate into `deliver`) and again
at `deliver`, a `citation` whose ref is `legal-approval:<record id>`. A test runs both SOPs through
the real SOP engine and shows that without it the ticket never reaches `deliver`.

`legal-approval` is **not an evidence kind** in `@hades/schemas` (`Evidence.kind` has seven values),
and a SOP definition can only name those. So the engine can only check that a citation exists, not
that it is a real Legal record. The real check is `SendGate` in `src/compliance`: it looks the record
up and refuses unless it is approved, by someone other than the requester, for this campaign and
the exact content hash, and not expired. To make the SOP gate native, add `legal-approval` to
`Evidence.kind` and to `producibleKinds`, then change the two `requires` lines.

## Opt-in contacts only

Email goes only to recipients the consent registry says opted in for the campaign's purpose and
are not suppressed (`SendGate` and `ConsentRegistry` in `packages/packs/src/compliance`, see its
README). The campaign skill reports counts, never addresses, and never builds a list itself.

## Social listening digest every 6 hours

`social-listening-digest` is for task type `marketing.listening-digest`. The cadence is 6 hours: a
scheduler opens one ticket per slot (00:00, 06:00, 12:00 and 18:00 UTC) and a missed slot is a
reported gap, not a backfill. The SOP is read-only. **No scheduler exists in this repository yet**
and neither `SopDefinition` nor `pack.json` has a schedule field, so the cadence is written in the
SOP's title and brief instructions and a test checks it there. Until a scheduler creates those
tickets, nothing runs this SOP by itself.

## No scraping where site terms forbid it

The marketing ceiling has no `net.fetch` and no `web.*` tool, so the pack cannot scrape at all:
listening goes through the platform search tool, and a test shows no role or skill here declares a
scraping tool. If a department ever gets one, `ScrapeGate` and the site-terms register in
`src/compliance` refuse a host with no reviewed `allowed` entry.

## Tools the pack assumes

`docs.read`, `docs.write`, `fs.*`, `email.draft` (all in the ceiling), and the `publish.*` family
above. The `publish.*` tools do not exist yet; the platform credentials behind them are handles that
vaultd injects at the last hop (invariant 1), never values the runtime holds.

## Known gaps

- **The send tool does not call the gate yet.** `SendGate` is tested on its own; wiring it in front of `publish.email.send` belongs to whoever builds that tool.
- **No scheduler** for the 6-hour digest (above).
- **`legal-approval` is a stand-in `citation`** at the SOP level (above).
- **Role split.** The tickets name content, social and campaign sub-teams; the roster has one `marketer`, so they are skills of it.
- **Skills here are unsigned** and install into quarantine like every pack; nothing in this repo holds a signing key.
- These tests use scripted executors and no model, so they show the machinery and the data agree. They say nothing about how well a model writes copy or follows a skill.
