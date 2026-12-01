---
name: email-campaign
description: Plan, draft and request the send of an email campaign to opted-in contacts, with an A/B test designed up front, a dry run through the consent gate and a send request that waits for legal sign-off and an approval card. Use when a ticket asks for a newsletter, a product announcement or any email to a list. Never reaches anyone without a recorded opt-in.
license: MIT
version: 0.1.0
requires:
  tools:
    [fs.read, fs.write, docs.read, docs.write, email.draft, publish.email.send, publish.email.stats]
  hosts: []
  classes: [read, write-local, publish]
task-types:
  - marketing.campaign
---

# Email campaign

An email campaign goes only to people who asked for it, and only after Legal and Compliance has signed off on exactly what is sent. The send itself is a request that the CEO approves on a card.

## Plan the test first

1. Name the consent purpose the campaign relies on (for example "newsletter"). Contacts who agreed to a different purpose are not on this list.
2. Write the A/B test plan before any copy: one variable only (the subject line, the first paragraph or the call to action), the hypothesis, the single metric that decides it (clicks on the main link is a better choice than opens), how the audience is split (a stable hash of the address into A and B, never a hand-picked group), the smallest group per variant that can show a difference, the analysis window and what a tie means.
3. Decide in advance what a win means. The metric and the window do not change after the results are in.

## Draft

4. Write both variants with the draft tool. Each carries the sender's real identity, the postal address, an honest subject line (no fake "Re:" or "Fwd:", no false urgency) and a working one-click unsubscribe. Every claim cites a workspace source.
5. Compute the content hash over both variants and both subject lines together. The legal approval covers that hash, and any later edit voids it.

## Dry run

6. Run the recipient list through the send gate as a dry run. Report counts only: allowed, and refused by reason (no consent, suppressed, consent expired, duplicate, invalid). No addresses go into any report or document. Whoever the gate refuses stays out; suppression always wins, even over a newer opt-in.
7. If the allowed count is below the smallest group the test needs, say so and stop. Do not widen the list, borrow contacts from another list or lower the bar to reach the number.

## Request the send

8. Check that the legal approval record exists, covers the hash from step 5 and has not expired. If not, stop and report it.
9. Submit the send request. The send tool runs every recipient through the gate again at the moment of sending, and the request stops for an approval card that shows both variants, the counts and the approval record. Wait for the decision. A denied or expired card ends the campaign for this ticket.

## After the send

10. Read the results with the stats tool at the end of the analysis window and apply the rule from step 3. Report the result, the size of the difference and whether the sample was large enough to trust it.
11. Report unsubscribes, bounces and complaints, and confirm each one is on the suppression list before anything else goes to that address.

## Rules

- Opt-in contacts only. Never use a purchased, scraped, imported or inferred list, and never add an address to a list yourself.
- A recipient the gate refuses is never reached by another route.
- Do not retry a denied card with other wording or another list. Report and stop.
