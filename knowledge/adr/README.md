# Architecture decision records

Short records of decisions that shape the project, in the form Context, Decision, Consequences. An accepted ADR is changed only by a new ADR that supersedes it.

| ADR                                              | Decision                                                                                | Status   |
| ------------------------------------------------ | --------------------------------------------------------------------------------------- | -------- |
| [0001](0001-typescript-core.md)                  | The core, including the trusted process, is strict TypeScript on Node 22                | accepted |
| [0002](0002-two-processes.md)                    | `vaultd` holds every key; `hades` holds handles and tokens; they talk over a socket     | accepted |
| [0003](0003-mit-license.md)                      | MIT for the project; vendored Apache-2.0 files keep their own notices                   | accepted |
| [0004](0004-node-sqlite-and-field-encryption.md) | `node:sqlite`; secrets and business data field-encrypted; memory text plaintext in v0.1 | accepted |
| [0005](0005-receipts-inside-the-gateway.md)      | The runtime only names an approved card; the gateway mints and consumes receipts        | accepted |
| [0006](0006-paper-only-trading.md)               | Trading is paper only; nothing routes a live order                                      | accepted |
| [0007](0007-coding-agent-goals-are-drafts.md)    | Goals from coding agents are tainted drafts; approval only in the console               | accepted |
| [0008](0008-tickets-as-files.md)                 | Tickets are markdown files with a generated index and an enforced meaning of `done`     | accepted |

## Writing one

Name it `NNNN-short-title.md`. Give it a status (`proposed`, `accepted`, `superseded by NNNN`) and a date. Keep it to one page. Say what you decided and what it costs. Changing a security invariant needs an ADR (see [security invariants](../policies/security-invariants.md)).
