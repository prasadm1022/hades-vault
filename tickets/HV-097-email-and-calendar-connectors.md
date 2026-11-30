---
id: HV-097
title: Email and calendar connectors
phase: P4
epic: connectors
area: packages/connectors
status: partial
priority: p2
depends_on:
  - HV-096
---

## Goal

IMAP, SMTP and CalDAV connectors.

## Acceptance criteria

- [x] Interfaces and a mock implementation pass conformance
- [x] Sending is class `publish`

## Notes

Real servers need sandbox accounts; the mock-backed version is what ships in v0.1.

- Status is `partial` on purpose: both criteria (interfaces plus mock pass conformance; sending is `publish`) are met and tested, but the goal, real IMAP, SMTP and CalDAV connectors, is not.
- Done: backend interfaces (`packages/connectors/src/mail/backends.ts`), `MailReadConnector`, `MailSendConnector` (`messages.send` is `publish`) and `CalendarConnector` (`events.create` is `publish`, as attendees get invitations), the in-memory mocks, and tests (`packages/connectors/test/mail.test.ts`): each connector passes the core conformance group, the HTTP group is skipped (no network involved), header-injection and recipient-cap abuse cases, replay and conflict on a reused key, hostile mail text bounded and stripped.
- Missing, and why: vaultd's egress is HTTP only with methods GET, HEAD, POST, PUT, PATCH, DELETE. IMAP and SMTP are TCP, and CalDAV needs `PROPFIND` and `REPORT`, so none can go through the egress port today. A real version needs a mail egress capability inside vaultd (a schemas and vaultd change) or connectors for an HTTP mail API (Gmail, Graph, JMAP), plus sandbox accounts. A real SMTP sender also needs a durable ledger of idempotency keys; the mock's is in memory.

## Progress

- 2026-11-30 in-progress
- 2026-11-30 partial: interfaces, mocks and publish class done; real IMAP/SMTP/CalDAV need egress support and sandbox accounts
