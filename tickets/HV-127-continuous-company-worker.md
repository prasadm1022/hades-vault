---
id: HV-127
title: Continuous company worker
phase: P7
epic: org
area: packages/cli
status: todo
priority: p1
depends_on:
  - HV-031
  - HV-038
  - HV-070
---

## Goal

A person confirms a charter and the company advances the work without them typing `hades run` for
every ticket: a worker picks the ready tickets, runs each through the same gated loop, stops for a
card or a veto, keeps going after a ticket that failed, and streams every stage to the console. That
is the "work and learn continuously" half of the dashboard complement; today a confirmed charter's
tickets wait for a person, and `schedule run-due --run` only moves the SOP slots a timer asks for.

## Acceptance criteria

- [ ] `hades work [--max <n>] [--interval <s>]` selects ready tickets in dependency order and runs
      them one at a time until none are ready, a limit is reached, the kill switch is engaged, or a
      card is waiting
- [ ] A card or a veto parks the worker with exit 7 instead of spinning on the same ticket; a failed
      ticket is retried at most the failure-loop guard's limit and never blocks the others
- [ ] Every ticket goes through the same gated loop as `run`: the same token, budget, receipt and
      taint rules, no widening for the unattended path
- [ ] The trace bus shows `goal.progress`, `ticket.state`, `turn.start` and `run.completed` for the
      work it starts, so the console's live runs move without a reload
- [ ] With `learn on` and the passphrase, runs are recorded as `run` records them, and the retro's
      lessons reach the lesson book; promotion still needs a person
- [ ] Tests with the scripted provider: two tickets drained in order, a card parks it, the kill
      switch stops it, a failing ticket does not loop
- [ ] `docs/quickstart.md`, the CLI reference and a runbook say how to run it (a terminal, cron or a
      systemd unit) and what it does not decide

## Notes

- Today: `run` runs one ticket; `schedule run-due --run` opens and runs the due SOP slots on a timer;
  a confirmed charter is broken into tickets by `reconcile` and then waits.
- `hades trace` already streams the events (HV-070); the console re-boots on a reconnect but a seat
  hired while a page is open is not drawn until a reload (a client-side limit recorded with the
  trace integration), so this ticket does not promise live staffing changes.
- The worker must not become a way to approve: it can wait for a card and report it, never decide
  one. The kill switch and the budget are checked before each ticket, not once at the start.
