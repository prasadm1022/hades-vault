# HR pack

Talent, Learning and Evaluation. HR proposes staffing, captures lessons and advises on performance.
It cannot hire, retire or change anyone's tools.

| Part   | What                                                                                            |
| ------ | ----------------------------------------------------------------------------------------------- |
| Roles  | `hr-talent` (staffing proposals) and `learning-reviewer` (retro lessons and performance advice) |
| SOPs   | `staffing-request` (`hr.staffing`, `hr.general`) and `performance-review-cycle` (`hr.review`)   |
| Skills | `staffing-proposal`, `retro-lessons`, `performance-review`                                      |

## Retirement on advice

The org retires an employee after 2 failed reviews, or at once after any guardrail breach
(`MAX_FAILED_REVIEWS` in `@hades/org`). HR reads the stored records, counts, compares its count with
the org's and advises keep, warn or retire. It has no tool that retires, and a test checks that the
number written in the skill is the number the org uses.

## Cannot widen anyone's hands

- `SopDefinition` has no permission field, and the loader refuses any role or skill tool whose name says hire, retire, grant, widen, sign, approve or override.
- HR's own tools are reads plus `org.proposal.write`, which writes a proposal, never a change.
- A staffing proposal names role template ids only; the org cuts the template's grants to the department ceiling when it hires.

## Performance has no role of its own

The tickets name a Performance team. The HR roster in `@hades/org` is `hr-talent`, `learning-reviewer`
and the generic `reviewer`, and the generic reviewer's tools do not reach org records, so
`learning-reviewer` carries the `performance-review` skill. A separate role needs a roster entry.

## Tools the pack assumes

`org.roster.read`, `org.charter.read`, `org.ticket.read`, `org.review.read` (read), `org.proposal.write` (write-local) and `fs.read`. The HR ceiling has no `docs.*`.
