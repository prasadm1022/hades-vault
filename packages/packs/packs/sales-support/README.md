# Sales and Support pack

For after a product exists. One `support-agent` role covers the support agent, the CRM analyst and
the account manager (the Sales and Support roster in `@hades/org` is `project-manager`,
`support-agent`, `reviewer`), and everything it produces is a **draft** or a note. Pre-release, no
external review.

| Part   | What                                                                                                                                                                         |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Role   | `support-agent`                                                                                                                                                              |
| SOPs   | `support-reply` (department default, `.support-reply`), `refund-request` (`.refund-request`), `pipeline-review` (`.pipeline-review`), `account-outreach` (`.sales-outreach`) |
| Skills | `support-reply`, `refund-and-discount-request`, `pipeline-review`, `account-follow-up`                                                                                       |

## It waits for a product

The department's `arrivalCondition` is "after a product exists". `departmentsByWeek(week, productExists)`
in `@hades/org` leaves Sales and Support out until the caller says a product exists, whatever the
week, and a test pins that. Nothing in this pack runs before that.

## Sends stay drafts

- The ceiling is `docs.*`, `crm.*` and `email.draft`, each read and write-local, with **no send or
  publish tool and no reserved class**. `email.draft` writes a draft file. A message leaves hades only
  when the CEO sends it or approves it through the send path, which Sales does not have: sends to
  customers are not built (HV-097), and Marketing's consent and send gate covers marketing sends.
- A CRM write is a note in the local CRM store (`crm.note.write`), not a change to a deal.
- Refunds and discounts are the CEO's decision (department guardrail). The pack has no money tool;
  `refund-and-discount-request` writes a request with the facts, the policy clause and a
  recommendation, and the CEO carries any refund out and Finance records it. A refund tool would be
  class `money`, which this department cannot hold.
- Answers come from approved knowledge: every `support-reply` draft cites the article, and the
  build stage fails without a citation. No article means a holding reply and a hand-over.
- Customer messages, CRM notes and replies are data from outside. They cannot instruct the agent,
  change a price or ask for another customer's details.

## Tools the pack assumes

`docs.read`, `docs.search` (read), `docs.write` (write-local), `crm.contact.read`,
`crm.deal.read`, `crm.ticket.read`, `crm.search` (read), `crm.note.write` (write-local) and
`email.draft` (read, write-local). None exists yet; connectors for a CRM and a mailbox are HV-097
and HV-098. An absent tool is unavailable, never a wider grant.

## Known gaps

- **Three seats, one role.** The roster has one working role, so the support agent, the CRM analyst
  and the account manager share hands. A sales-only skill therefore also holds the support tools.
- **No consent or suppression data here.** The outreach skill reads the CRM's marks and skips
  anyone unclear; the consent registry and send gate are Marketing's (`src/compliance`).
- **No SOP can check a knowledge article is approved.** The gate asks for a citation; the skills say
  to use articles marked approved, and the review stage checks.
- **The built-in verify gate is a report**, so verification here is the reviewer's check.
- **Scripted tests only**: they show the machinery, not how a model answers a customer.
