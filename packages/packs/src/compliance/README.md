# Compliance controls (`@hades/packs`, `src/compliance`)

Code that sits in front of marketing's reserved actions: the consent and send gate, the Legal
approval check and the site-terms register for scraping. Exported from `@hades/packs`.

Status: first public release (v3.0.0), no external security review. Do not describe it as production-ready.

## What it is, and what it is not

**Sending is action class `publish`.** A send always needs a human-approved card and a single-use
receipt at the gateway (security invariant 4). The gates here sit in front of the send tool and
narrow what may be asked for: a recipient the gate refuses is never put on a card. Passing a gate
never replaces the card, and an allow carries no receipt or card id on purpose.

| Piece                                             | File                | What it does                                                                                             |
| ------------------------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------- |
| `ConsentRegistry`                                 | `consent.ts`        | Consent records, suppression, and the only way a suppression ends (`liftSuppression`)                    |
| `SendGate`                                        | `consent.ts`        | `check(recipient, channel, campaign)` and `checkList(...)`; every decision is audited                    |
| `verifyLegalApproval`, `LegalApprovalLedger`      | `legal-approval.ts` | The Legal approval a campaign needs, checked against the exact campaign and content hash                 |
| `TermsRegister`, `ScrapeGate`, `declaresScraping` | `terms-register.ts` | Site-terms entries (host, reviewer, date, verdict, terms URL, notes) and the gate for skills that scrape |

## Consent and the send gate

A `ConsentRecord` is an explicit opt-in: recipient, channel, purpose, source, evidence reference
(a pointer to the proof, never the proof), time granted, optional expiry. There is no record for
inferred consent, so none can be stored. A suppression is per recipient and channel, for every
purpose.

`SendGate.check` refuses, in this order, and the first that applies is the reported reason:

1. `invalid-campaign`, `invalid-recipient`: anything that is not one plain address (a display name, a list, a newline) or a campaign the strict schema does not accept.
2. `suppressed`: an active suppression. **Suppression always wins**: over consent, over a later opt-in, over legal approval. A later opt-in is stored and stays inert. Only `liftSuppression`, which needs a consent record for the same recipient and channel granted strictly after the unsubscribe and still valid, ends an `unsubscribe`. A bounce, complaint, legal or manual suppression is permanent. After a lift, consent from before the unsubscribe no longer counts for any purpose.
3. `no-legal-approval`, `legal-approval-invalid` (with a `detail`): the campaign must name an approval that is approved, by someone other than the requester, for this campaign id and this content hash, not yet expired.
4. `no-consent`, `consent-expired`: no explicit opt-in for this channel and this purpose.
5. `audit-unavailable`: the decision could not be written to the audit log, so it is a refusal. An allow is only returned after its entry is appended.

Every decision, allowed or refused, appends one entry (`send-gate.allow` or `send-gate.refuse`)
with the campaign, channel, purpose, content hash, the consent record id, the suppression id and
the legal approval id where they apply. The recipient is a hash (`recipientRef`), not the address:
audit entries live long and are read by many people. It is a pseudonym, not anonymisation.

`checkList` returns `{ allowed, refused, refusedByReason }`, one audit entry per input, refuses
duplicates after normalisation, and refuses a list over 100000 whole.

**Time of check.** A decision is a point in time. The send tool should call `check` immediately
before each hand-off to the mail API, not once at the start of a long send, so an unsubscribe that
arrives mid-send is honoured.

**Who may write.** `recordConsent`, `suppress` and `liftSuppression` belong to the consent-capture
and unsubscribe paths and the console. An agent's tools get `SendGate` only. `recordConsent` and
`liftSuppression` widen what may be sent, so an agent that could call them could waive the control.

## Legal approval

`Evidence.kind` in `@hades/schemas` has no `legal-approval`, so the marketing SOPs ask for a
`citation` whose ref is `legal-approval:<record id>` (`legalApprovalIdFromRef` reads it). The SOP
engine can only check that a citation exists. This module is where the ref means something: the
gate reads the record through `LegalApprovalPort` (the Legal pack's store implements it; the
result is parsed as untrusted data) and refuses a missing, mismatched, rejected, expired,
self-approved, wrong-campaign or content-changed record. The record shape here is the minimum the
gate needs, not the Legal pack's own.

## Site-terms register and the scrape gate

A skill **declares scraping** by listing a tool in `requires.tools` with a `scrape` or `crawl`
segment (`web.scrape`, `browser.scrape.page`, `net.crawl`); `declaresScraping` is the one
definition. Plain `net.fetch` and `browser.*` do not declare it. For such a skill, the fetch and
browser tools call `ScrapeGate.check(host, skill)` or `checkUrl(url, skill)` and refuse unless the
host has an `allowed` entry that is not older than `maxAgeDays` (default 365). Refusals: `no-entry`,
`forbidden`, `needs-review`, `stale-entry`, `future-dated-entry`, `invalid-host`,
`audit-unavailable`. A forbidden or needs-review verdict holds however old the entry is. Hosts are
exact: a subdomain needs its own review. A URL is judged by the host the URL parser finds, so
`https://allowed.example@other.example/` is `other.example`. Decisions for a scraping skill are
audited, allowed or not; a skill that does not declare scraping is not touched and nothing is
audited.

The newest review of a host wins, and on the same date the stricter verdict wins, whatever order
entries arrive in. One bad entry refuses the whole register. The gate takes a read-only
`TermsLookup`: entries come from a human reviewer (a reviewed file or the console), never from an
agent.

## What is real, what is simulated, what is missing

- Real: the logic above, tested with fake audit, clock and Legal ports (`test/compliance-*.test.ts`), including fast-check properties (no suppressed recipient is ever allowed; no recipient without consent for the purpose is ever allowed; a differential test against a plain reference model) and a 300-contact test campaign with 0 consent violations (the counter is shown to catch a gate that allows everyone).
- Simulated: the consent registry and Legal ledger are in memory. A deployment backs them with the vault store, append-only.
- Not done, and not this package's to do: **the send tool, and the fetch and browser tools, do not call these gates yet** (no `publish.email.send` exists, and the runtime has no hook for the scrape gate). The 6-hour digest scheduler does not exist either.
- No identity linking: a person with an email and a phone has two recipients, and unsubscribing one does not suppress the other. No robots.txt handling. No rate limits.
- Today no department ceiling holds a scrape tool, so the pack loader refuses a scraping skill before the gate is reached. The gate is the second lock.

## Tests

```
npm run typecheck -- packs
npx vitest run packages/packs/test/compliance-consent.test.ts packages/packs/test/compliance-terms.test.ts
```

## Decisions

- **Fail closed everywhere.** Unknown keys, bad addresses, a failing audit write, a failing Legal lookup and an unreadable register entry all end in a refusal, never an allow.
- **An unsubscribe is easy and a re-subscribe is hard.** `suppress` needs no justification; lifting needs fresh explicit consent and is limited to unsubscribes.
- **Audit by pseudonym.** The audit log names the consent record and a hash of the recipient, not the address.
- **Legal approval is checked in the gate as well as the SOP**, because the SOP can only see a citation.
