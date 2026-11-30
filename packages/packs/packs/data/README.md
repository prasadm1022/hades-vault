# Data and Analytics pack

An analytics engineer and a data-quality analyst in one read-only role. They answer questions with
aggregates and report on how fit a dataset is. They change nothing and show no one's personal data.

| Part   | What                                                                                                        |
| ------ | ----------------------------------------------------------------------------------------------------------- |
| Roles  | `data-analyst`                                                                                              |
| SOPs   | `analytics-report` (department default, `.analysis`), `data-quality-review` (`.pipeline`, `.quality-check`) |
| Skills | `analytics-report`, `data-quality-check`                                                                    |

## Read-only

- Every grant of the role, and every skill request, has the class `read` and nothing else. The role has no write tool and no `net.fetch`, so there is no network and no path to send data anywhere.
- The skills work on aggregates, refuse row-level output and groups smaller than five, and keep identifiers out of reports (they refer to records by key).
- Reports are the run's final text. A role that cannot write cannot save a file, so evidence summaries stay short and the full report lives in the run record.

## The ceiling still has write classes

The Data ceiling in `@hades/org` is `fs.*` and `data.*` with `read` and `write-local`, plus `net.fetch`.
The pack never uses the write classes, but the ticket asks for a ceiling with no write classes, and
that is a change to `packages/org/src/departments.ts`, which this package does not own. Until it is
made, read-only holds because of the role template and the skills, which a test checks, and not
because the ceiling forbids more.

## Sub-teams

The tickets name an analytics engineer and a data-quality analyst. The Data roster in `@hades/org`
has one analyst role, so they are two skills of `data-analyst`.

## Tools the pack assumes

`data.query` (aggregate queries), `data.schema` and `data.profile` (read-only), plus `fs.read`, `fs.list` and `fs.search`. The `data.*` tools do not exist yet.
