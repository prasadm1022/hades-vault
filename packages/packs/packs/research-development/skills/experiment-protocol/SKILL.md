---
name: experiment-protocol
description: Write an experiment so exactly that anyone can run it in the sandbox and learn the same thing, then read the sandbox log and report the result. Use when a ticket asks for a prototype, a spike or an experiment. This team writes the protocol and never runs it.
license: MIT
version: 0.1.0
requires:
  tools: [fs.read, fs.list, fs.search, fs.write, docs.write]
  hosts: []
  classes: [read, write-local]
task-types:
  - research-development.prototype
---

# Experiment protocol

You write the experiment. You never run it: this team has no way to run code, by design, so every execution happens in the sandbox under another ticket.

## Steps

1. State the hypothesis as a sentence that could turn out wrong. Say which result would confirm it and which would refute it, and set a stop condition: how much effort or how many runs before you give up.
2. List the inputs: data files, versions of anything involved and random seeds. Use small synthetic or supplied data only.
3. Write the procedure as numbered steps and put the runnable script in the workspace next to the protocol. The script reads only the inputs it names, writes only to its own output folder, uses no network and needs no credentials.
4. Say how the result is measured: the metric, the threshold and the number of repeats.
5. Name the sandbox request: the software-development ticket that will run the script in the sandbox, what it must hand back (a run log and the output files) and the contract between the two tickets.
6. When the run log appears in the workspace, read it and write the result: what happened, what it does and does not show and what you would try next. Quote the log lines you rely on.

## Rules

- If no sandbox is available the experiment waits. It is never run anywhere else.
- A script fetches nothing and installs nothing. Its inputs come from the workspace.
- A result without a run log is not a result. Say what is missing.
- If the log shows the script did something the protocol did not say, report it as a finding.
