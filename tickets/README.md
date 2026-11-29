# Tickets

The build plan, as work items. One markdown file per ticket: `HV-###-slug.md`, with YAML front matter and a body.

```
id, title, phase (P0..P7, REL), epic, area (the package or folder it changes),
status, priority (p0 gate-critical, p1, p2), depends_on, reuse (copy, adapt, integrate,
reimplement, reference, new), gate
```

Body: `## Goal`, `## Acceptance criteria` (checkboxes), optional `## Notes`, and a `## Progress` log.

## Status

| Status             | Meaning                                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------- |
| `todo`             | Not started                                                                                             |
| `in-progress`      | Someone is on it                                                                                        |
| `partial`          | Works, with the gaps named in the ticket                                                                |
| `done`             | Every acceptance criterion is ticked and has a test or a document that shows it                         |
| `blocked-external` | Needs something outside this repo: counsel, an external review, real accounts, hardware, a paid licence |
| `deferred`         | Deliberately later                                                                                      |

`done` is enforced: `npm run check:tickets` fails if a `done` ticket has an unticked box. Do not tick a box you have not verified.

## Working a ticket

```
npm run tickets -- next --area packages/vault     # unblocked todo tickets, p0 first
npm run tickets -- status HV-012 in-progress
# ... build it, with tests ...
# tick the boxes in the ticket file, then:
npm run tickets -- status HV-012 done "keystore with recovery key"
```

Do not edit `INDEX.md`; it is generated (`npm run tickets -- index`).

## Phases

The plan has eight phases over about 46 weeks for a team of 5 to 6 engineers. This repository was built in one autonomous pass, so the phases are an ordering and a set of exit gates, not a calendar. See [INDEX.md](INDEX.md) for the live status and `knowledge/plan/` for the original plan.

Gate tickets (`gateP1` to `gateP5`) are end-to-end suites in `packages/evals`. They run on scripted providers: they test the machinery, not model quality.
