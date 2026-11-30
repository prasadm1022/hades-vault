# Executive Office pack

The chief of staff, the intake analyst and the project manager. They turn goals into charter drafts,
review the portfolio, write briefs and decision memos and lead teams through the loop. They advise and
propose. Only the CEO decides.

| Part   | What                                                                                                                 |
| ------ | -------------------------------------------------------------------------------------------------------------------- |
| Roles  | `project-manager` (generic: any department may hire one), `chief-of-staff`, `intake-analyst`                         |
| SOPs   | `goal-intake` (`executive.intake`, `.general`), `portfolio-planning` (`.planning`), `decision-support` (`.decision`) |
| Skills | `goal-to-charter`, `product-brief`, `portfolio-review`, `decision-memo`, `team-brief-and-delivery`                   |

## Cannot approve for the CEO

- No role holds a tool that approves, confirms, signs or overrides (the loader refuses such tool names for every pack), and no template holds a reserved class: the Executive ceiling has none.
- Every skill says in its own words that it cannot approve, confirm or sign off for the CEO (a test checks each one), and tells the reader which card the CEO will see.
- Their output goes through `org.proposal.write`, which creates a proposal for the CEO's console; the confirmation of a charter is an org card that only a human decision applies.
- The SOPs' deliver stages hand a request to the CEO and wait.

## Sub-teams

The tickets name a portfolio office and a product manager. The Executive roster in `@hades/org` has
no such roles, so they are skills: `portfolio-review` for the chief of staff and `product-brief` for
the intake analyst. A separate role needs a roster entry in `@hades/org`.

## Tools the pack assumes

`org.charter.read`, `org.ticket.read`, `org.roster.read`, `org.budget.read` (read), `org.proposal.write` (write-local), `docs.read`, `docs.write` and `fs.read`.
