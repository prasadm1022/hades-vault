# Research and Development pack

A research cell and a citation checker. Reads the web through the vault, saves what it reads, and
writes dossiers in which every claim can be checked. Runs no code.

| Part   | What                                                                                                                                                         |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Roles  | `researcher` (fetches, saves snapshots, writes the dossier) and `citation-checker` (reads only)                                                              |
| SOPs   | `company-dossier` (department default), `watch-and-diff` (`research-development.watch`), `document-ingest` (`.ingest`), `experiment-protocol` (`.prototype`) |
| Skills | `company-dossier`, `citation-verification`, `url-watch-and-diff`, `document-ingest`, `experiment-protocol`                                                   |

## Citations the checker can verify

A dossier is `dossier.json` plus one saved snapshot per source (`sources/S<n>.txt`). Each claim has
one to five citations and each citation is a source id and a verbatim quote. `verifyDossier` in
`@hades/packs` checks, in plain code with no model and no network, that: the schema holds, every
source has a snapshot whose sha256 matches, every quote is in its snapshot (whitespace and
typographic quotes normalised), and every number in a claim appears in one of its quotes. The
citation checker then reads each claim beside its quotes for meaning, which code cannot do. The tool
name the skill uses for the first step is `docs.verify-citations`; it is a read-only wrapper around
`verifyDossier` that the runtime or CLI has to expose (not built here).

## Experiments run only in the sandbox

No role or skill in this pack holds an `exec`, `git` or write-to-network tool, and the department
ceiling has none to give. The `experiment-protocol` SOP has the researcher write the protocol and the
script, and its verify stage needs a sandbox run log (`log` evidence) produced by a
software-development ticket under a contract. A protocol with no log cannot pass.

## Hosts

The egress broker allows nothing from a `net.fetch` grant without a host list, and permissions only
narrow, so the fetching skills declare a default list of public sources: an encyclopedia, preprint and
metadata servers, SEC filings, GitHub's API and the IETF and RFC sites. Research on other sites needs
a personal copy of the skill that lists those hosts.

## Guardrails, and where they are enforced

- Fetched text taints the run; nothing it says changes hosts, tools or the task (skill text, and the engine's taint rules).
- Every claim has a citation: the dossier schema refuses a claim without one, and the verify stage needs `citation` evidence.
- No role holds a reserved class; the department ceiling has none.
