/** `hades schedule`: list the schedules packs declare, open what is due, bind a charter to one. */
import { existsSync } from "node:fs";
import { dueRuns, nextSlot, SqliteOrgStore, type SopDefinition } from "@hades/org";
import { argc, flag, str, type CommandSpec, type Invocation, type Outcome } from "../command";
import { openCompany } from "../company";
import { readConfig } from "../config";
import type { CliContext } from "../context";
import { CliError, ExitCode } from "../exit";
import { clean } from "../io";
import { loadPackSet } from "../packs";
import { table } from "../render";
import { readScheduleState, slotTicket, withScheduleLock, writeScheduleState } from "../schedule";
import { connect } from "../vaultctl";
import { runCommand } from "./work";

/**
 * The SOP definitions that declare a schedule: those of the packs the loader accepts (the same
 * packs `run` installs). A `hades.mjs` copied away from its `packs` folder has no packs directory
 * beside it, so there the answer is an error that says so, not an empty list that would look like
 * "nothing is scheduled";
 * a pack the loader refuses is an error with the loader's own message, not an omission.
 */
async function scheduledSops(ctx: CliContext): Promise<SopDefinition[]> {
  let sops: readonly SopDefinition[];
  if (ctx.makeSops) sops = await ctx.makeSops();
  else {
    const set = await loadPackSet(ctx);
    if (set.packs.length === 0) {
      throw new CliError(
        ExitCode.failure,
        "the department packs could not be found, so no schedule is known",
        set.absent ??
          "Packs are read from the packs folder beside hades.mjs (`dist/packs` after a build); keep the two together.",
      );
    }
    sops = set.packs.flatMap((p) => p.sops);
  }
  return sops.filter((s) => s.schedule !== undefined);
}

function sopArg(sops: readonly SopDefinition[], id: string | undefined): SopDefinition {
  const def = sops.find((s) => s.id === id);
  if (!def) {
    throw new CliError(
      ExitCode.usage,
      `no scheduled SOP called ${clean(id ?? "").slice(0, 60)}`,
      `Scheduled: ${sops.map((s) => s.id).join(", ") || "none"}.`,
    );
  }
  return def;
}

export const scheduleCommand: CommandSpec = {
  name: "schedule",
  summary: "list pack schedules, open the tickets that are due (run it from cron), bind a charter",
  usage: [
    "schedule list",
    "schedule run-due [--run] [--passphrase-stdin]",
    "schedule enable <sop-id> --charter <charter-id>",
    "schedule disable <sop-id>",
  ],
  subcommands: ["list", "run-due", "enable", "disable"],
  defaultSub: "list",
  options: {
    charter: {
      type: "string",
      description: "(enable) an active charter you confirmed; each slot's ticket belongs to it",
    },
    run: {
      type: "boolean",
      description:
        "(run-due) also run each ticket it opened, as `hades run` does, one after another",
    },
    "passphrase-stdin": {
      type: "boolean",
      description: "(run-due --run) with `hades learn on`: the vault passphrase, from stdin",
    },
  },
  async run(inv): Promise<Outcome> {
    const { ctx, paths } = inv;
    // Checked first, like every usage error: before anything is read.
    if (flag(inv, "run") && inv.sub !== "run-due") {
      throw new CliError(ExitCode.usage, "--run goes with `schedule run-due`");
    }
    readConfig(paths);
    if (inv.sub === "list") {
      argc(inv, 0, 0, "no arguments");
      return list(inv);
    }
    if (inv.sub === "run-due") {
      argc(inv, 0, 0, "no arguments");
      // Slots are opened under the lock; the tickets are run after it is released, so a run that
      // parks on a card for hours cannot make the next timer find the lock taken and miss a slot.
      const opened = await withScheduleLock(
        paths.scheduleState,
        () => ctx.now().getTime(),
        () => runDue(inv),
      );
      return flag(inv, "run") ? runOpened(inv, opened) : opened;
    }
    const [id] = argc(inv, 1, 1, "<sop-id>");
    return inv.sub === "enable" ? enable(inv, id as string) : disable(inv, id as string);
  },
};

async function list(inv: Invocation): Promise<Outcome> {
  const { ctx, paths } = inv;
  const sops = await scheduledSops(ctx);
  const state = readScheduleState(paths.scheduleState);
  const now = ctx.now();
  const due = new Map(
    dueRuns(
      now,
      sops.map((s) => ({ id: s.id, schedule: s.schedule as string })),
      state.lastRuns,
    ).map((d) => [d.id, d]),
  );
  const rows = sops.map((s) => ({
    id: s.id,
    department: s.department,
    schedule: s.schedule as string,
    charterId: state.charters[s.id] ?? null,
    lastSlot: state.lastRuns[s.id] ?? null,
    due: due.has(s.id),
    missed: due.get(s.id)?.missed ?? 0,
    nextSlot: nextSlot(s.schedule as string, now).toISOString(),
  }));
  const text = rows.length
    ? table(
        ["sop", "department", "schedule", "charter", "last slot", "next slot", "state"],
        rows.map((r) => [
          r.id,
          r.department,
          r.schedule,
          r.charterId ?? "off",
          r.lastSlot ?? "never",
          r.nextSlot,
          r.charterId === null ? "not enabled" : r.due ? "due" : "ok",
        ]),
      )
    : "No pack declares a schedule.";
  return { data: { now: now.toISOString(), schedules: rows }, text };
}

interface Opened {
  sop: string;
  slot: string;
  ticketId: string;
  missed: number;
}
interface Skipped {
  sop: string;
  slot: string;
  reason: string;
}

async function runDue(inv: Invocation): Promise<Outcome> {
  const { ctx, paths } = inv;
  const sops = await scheduledSops(ctx);
  const state = readScheduleState(paths.scheduleState);
  const now = ctx.now();
  const due = dueRuns(
    now,
    sops.map((s) => ({ id: s.id, schedule: s.schedule as string })),
    state.lastRuns,
  );
  if (due.length === 0) {
    return { data: { opened: [], skipped: [], due: 0 }, text: "Nothing is due." };
  }
  // Only now does it need vaultd: a timer that finds nothing due costs nothing and needs nothing.
  const c = await connect(paths, { console: false });
  const company = openCompany(ctx, paths, {
    approvals: c.runtime.ports.approvals,
    audit: c.runtime.ports.audit,
  });
  const opened: Opened[] = [];
  const skipped: Skipped[] = [];
  try {
    for (const run of due) {
      const def = sops.find((s) => s.id === run.id) as SopDefinition;
      const charterId = state.charters[run.id];
      if (!charterId) {
        skipped.push({ sop: run.id, slot: run.slot, reason: "not enabled" });
        continue;
      }
      const charter = company.store.charters.get(charterId);
      if (!charter || charter.status !== "active") {
        skipped.push({
          sop: run.id,
          slot: run.slot,
          reason: charter ? `its charter is ${charter.status}, not active` : "its charter is gone",
        });
        continue;
      }
      const ticket = slotTicket({ def, run, charter, now });
      // A retry after a crash finds the ticket it already made for this slot.
      if (!company.store.tickets.get(ticket.id)) company.store.tickets.put(ticket);
      await c.runtime.ports.audit.append({
        actor: "cli",
        action: "schedule.slot-opened",
        subject: ticket.id,
        data: { sop: run.id, slot: run.slot, missed: run.missed, charterId },
      });
      state.lastRuns[run.id] = run.slot;
      writeScheduleState(paths.scheduleState, state);
      opened.push({ sop: run.id, slot: run.slot, ticketId: ticket.id, missed: run.missed });
    }
  } finally {
    company.close();
    c.close();
  }
  const text = [
    ...opened.map(
      (o) =>
        `opened ${o.ticketId} for ${o.sop}, slot ${o.slot}${
          o.missed > 0
            ? ` (${o.missed} earlier slot(s) missed: reported as gaps, not backfilled)`
            : ""
        }`,
    ),
    ...skipped.map((s) => `skipped ${s.sop}, slot ${s.slot}: ${s.reason}`),
    opened.length ? "Run a ticket with: hades run <ticket-id>" : "",
  ]
    .filter(Boolean)
    .join("\n");
  return { data: { due: due.length, opened, skipped }, text };
}

interface RunReport {
  ticketId: string;
  exit: number;
  /** What `hades run` reported, or why it could not run. */
  result?: unknown;
  error?: string;
}

/**
 * `run-due --run`: one timer entry opens each due slot and runs its ticket through the same gated
 * loop as `hades run` (budget, vetoes, cards), one after another. Only the tickets this call
 * opened are run: a slot that was missed stays a gap and an earlier ticket that never ran is not
 * picked up late. A ticket that cannot run does not stop the others; the exit code is the worst
 * one (a failure before waiting on a person before ok).
 */
async function runOpened(inv: Invocation, due: Outcome): Promise<Outcome> {
  const data = due.data as { opened: Opened[] };
  const runs: RunReport[] = [];
  const lines: string[] = [];
  for (const o of data.opened) {
    try {
      const r = await runCommand.run({
        ...inv,
        sub: undefined,
        positionals: [o.ticketId],
        values: { "passphrase-stdin": inv.values["passphrase-stdin"] },
      });
      runs.push({ ticketId: o.ticketId, exit: r.exit ?? ExitCode.ok, result: r.data });
      lines.push(r.text);
    } catch (e) {
      const exit = e instanceof CliError ? e.exit : ExitCode.failure;
      const error = e instanceof CliError ? e.message : "unexpected failure";
      runs.push({ ticketId: o.ticketId, exit, error });
      lines.push(`ticket ${o.ticketId}: not run: ${clean(error)}`);
    }
  }
  const failed = runs.find((r) => r.exit !== ExitCode.ok && r.exit !== ExitCode.waiting);
  const exit =
    failed?.exit ??
    (runs.some((r) => r.exit === ExitCode.waiting) ? ExitCode.waiting : ExitCode.ok);
  return {
    data: { ...(due.data as object), runs },
    text: [due.text, ...lines].filter(Boolean).join("\n"),
    exit,
  };
}

async function enable(inv: Invocation, id: string): Promise<Outcome> {
  const { ctx, paths } = inv;
  // Recurring work is a decision about what the company does on its own: a person makes it.
  if (!ctx.io.interactive) {
    throw new CliError(ExitCode.denied, "enabling a schedule needs a person at a terminal");
  }
  const def = sopArg(await scheduledSops(ctx), id);
  const charterId = str(inv, "charter");
  if (!charterId) throw new CliError(ExitCode.usage, "missing option: --charter <charter-id>");
  if (!existsSync(paths.orgDb)) throw new CliError(ExitCode.failure, "there is no work yet");
  const store = new SqliteOrgStore(paths.orgDb);
  let problem: string | undefined;
  try {
    const charter = store.charters.get(charterId);
    if (!charter) problem = `no charter ${clean(charterId).slice(0, 60)}`;
    else if (charter.status !== "active") {
      problem = `charter ${charter.id} is ${charter.status}: confirm it first (hades inbox)`;
    } else if (
      ![charter.leadDepartment, ...charter.supportingDepartments].includes(def.department)
    ) {
      problem = `charter ${charter.id} is not for the ${def.department} department`;
    }
  } finally {
    store.close();
  }
  if (problem) throw new CliError(ExitCode.failure, problem);
  const c = await connect(paths, { console: false });
  try {
    const state = readScheduleState(paths.scheduleState);
    state.charters[def.id] = charterId;
    writeScheduleState(paths.scheduleState, state);
    await c.runtime.ports.audit.append({
      actor: "cli",
      action: "schedule.enabled",
      subject: def.id,
      data: { charterId, schedule: def.schedule },
    });
  } finally {
    c.close();
  }
  return {
    data: { sop: def.id, schedule: def.schedule, charterId },
    text: `${def.id} (${def.schedule}) now opens its slot tickets under charter ${charterId}.`,
  };
}

async function disable(inv: Invocation, id: string): Promise<Outcome> {
  const { paths } = inv;
  // Stopping is always allowed: no terminal, no proof, and it works with vaultd down.
  const state = readScheduleState(paths.scheduleState);
  const was = state.charters[id];
  delete state.charters[id];
  writeScheduleState(paths.scheduleState, state);
  let audited = false;
  try {
    const c = await connect(paths, { console: false });
    try {
      await c.runtime.ports.audit.append({
        actor: "cli",
        action: "schedule.disabled",
        subject: id,
        data: {},
      });
      audited = true;
    } finally {
      c.close();
    }
  } catch {
    // vaultd is not running: the schedule is off all the same, it is only not in the audit log.
  }
  return {
    data: { sop: id, wasEnabled: was !== undefined, audited },
    text: `${id} is off.${audited ? "" : " (vaultd is not running, so this was not audited.)"}`,
  };
}
