# HR pack

Talent, Learning and Evaluation, and Performance. HR proposes staffing, captures lessons, advises on
performance and on graduation levels. It cannot hire, retire, promote or change anyone's tools.

| Part   | What                                                                                                                                              |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Roles  | `hr-talent` (staffing proposals) and `learning-reviewer` (retro lessons, performance and graduation advice)                                       |
| SOPs   | `staffing-request` (`hr.staffing`, `hr.general`), `performance-review-cycle` (`hr.review`) and `graduation-review-cycle` (`hr.graduation-review`) |
| Skills | `staffing-proposal`, `retro-lessons`, `performance-review`, `graduation-review`                                                                   |

## Retirement on advice

The org retires an employee after 2 failed reviews, or at once after any guardrail breach
(`MAX_FAILED_REVIEWS` in `@hades/org`). HR reads the stored records, counts, compares its count with
the org's and advises keep, warn or retire. It has no tool that retires, and a test checks that the
number written in the skill is the number the org uses.

## Graduation review (Learning and Evaluation)

`graduation-review` reads the levels (`org.level.read`) and the graduation report the learning plane
saves, and advises who is ready for the next level, who is one criterion short and who was
demoted. It never writes a level: the learning plane writes them, org never promotes, and HR holds
no tool that could. The thresholds in the skill are the learning plane's own (20 shadow runs, 80%
plan agreement, 85% held-out; 30 assisted runs within 5 points of the teacher at half the cost; 60
days at G2; review one run in 5 at G2 and one in 20 at G3; demotion on a violation, a regression alarm
or a drop of more than 10 points), and `test/hr.test.ts` fails if a number in the skill differs from
the constant in `@hades/learning`. Money, trading, credential, cloud, publish and irreversible task
types graduate preparation work only, whatever the level, and the skill says so.

A demotion is not a failed review. Retirement still counts failed reviews and guardrail breaches
only, and the advice never suggests retiring someone because of a level.

## Cannot widen anyone's hands

- `SopDefinition` has no permission field, and the loader refuses any role or skill tool whose name says hire, retire, grant, widen, sign, approve or override.
- HR's own tools are reads plus `org.proposal.write`, which writes a proposal, never a change.
- A staffing proposal names role template ids only; the org cuts the template's grants to the department ceiling when it hires.

## Performance has no role of its own

The tickets name a Performance team. The HR roster in `@hades/org` is `hr-talent`, `learning-reviewer`
and the generic `reviewer`, and the generic reviewer's tools do not reach org records, so
`learning-reviewer` carries the `performance-review` skill. A separate role needs a roster entry.

## Tools the pack assumes

`org.roster.read`, `org.charter.read`, `org.ticket.read`, `org.review.read`, `org.level.read` (read), `org.proposal.write` (write-local) and `fs.read`. The HR ceiling has no `docs.*`.

## Known gaps

- **The graduation figures come from a report.** Nothing computes a graduation criterion inside HR;
  the learning plane's `GraduationManager` does, and a person or the CLI has to save its report
  where HR can read it. The `org.level.read` tool and the report file do not exist yet.
- **The loader cannot refuse a level write by name.** The HR ceiling is `org.*` read and
  write-local, and `org.level.write` carries no word the loader forbids (a level tool has to be
  readable, so `level` cannot be one). What stops it is that no role holds one: HR's only write tool
  is `org.proposal.write`, and a test fails if any pack names a tool that promotes, demotes or sets a
  level.
- **Scripted tests only.** They show the data is consistent and the SOP runs; they say nothing
  about how well a model advises.
