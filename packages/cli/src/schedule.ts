/**
 * Recurring work, the CLI's part: the record of what ran, the lock that keeps two timers from
 * running at once, and the ticket one slot opens. When work is due is decided by `dueRuns` in
 * `@hades/org` (pure); nothing here starts a daemon or a timer: the user's cron or systemd timer
 * calls `hades schedule run-due`.
 *
 * Recurring work is authorized once, by a person, like any goal: `schedule enable` binds a charter
 * a person already confirmed (and that is still active) to a schedule, and every slot's ticket
 * belongs to that charter. Without the binding, or once the charter is no longer active, a due
 * slot opens nothing. A ticket does not run by itself either: it goes through the same gated loop
 * (`hades run`), with the budget, vetoes and cards that apply to any ticket.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { nextSlot, type DueRun, type OrgTicket, type SopDefinition } from "@hades/org";
import type { Charter } from "@hades/schemas";
import { z } from "zod";
import { CliError, ExitCode } from "./exit";

export const ScheduleState = z.strictObject({
  version: z.literal(1),
  /** The slot (an ISO time, UTC) each schedule last ran for. Not when it ran: which slot it was for. */
  lastRuns: z.record(z.string(), z.iso.datetime()),
  /** The active charter a person bound to each schedule. */
  charters: z.record(z.string(), z.string().min(1).max(128)),
});
export type ScheduleState = z.infer<typeof ScheduleState>;

export const emptyScheduleState = (): ScheduleState => ({ version: 1, lastRuns: {}, charters: {} });

const MAX_STATE_BYTES = 1_000_000;

/**
 * A record that is there but cannot be read is an error, not an empty record: reading it as empty
 * would run every slot again, and the person has to look at it anyway.
 */
export function readScheduleState(file: string): ScheduleState {
  if (!existsSync(file)) return emptyScheduleState();
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > MAX_STATE_BYTES) throw new Error("not a plain small file");
    return ScheduleState.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    throw new CliError(
      ExitCode.failure,
      "the schedule record is damaged, so nothing was run",
      `Fix or remove ${file}. Removing it makes every schedule due for its current slot only.`,
    );
  }
}

/** Atomic and private: a temp file in the same directory, mode 0600, then a rename. */
export function writeScheduleState(file: string, state: ScheduleState): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(ScheduleState.parse(state), null, 2)}\n`, {
    mode: 0o600,
    flag: "w",
  });
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

/** A lock older than this was left by a run that died. */
export const STALE_LOCK_MS = 15 * 60_000;

/**
 * One `run-due` at a time. The lock is a file created exclusively; a second run exits with an
 * error instead of waiting (a timer will call again), and a lock left by a dead run is replaced
 * once it is older than `STALE_LOCK_MS` (by the file's own modification time).
 */
export async function withScheduleLock<T>(
  stateFile: string,
  nowMs: () => number,
  fn: () => Promise<T>,
): Promise<T> {
  const lock = `${stateFile}.lock`;
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(lock, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let age: number;
      try {
        age = nowMs() - statSync(lock).mtimeMs;
      } catch {
        continue; // it went away between the two calls: try again
      }
      if (age <= STALE_LOCK_MS || attempt > 0) {
        throw new CliError(
          ExitCode.failure,
          "another `schedule run-due` is running, so this one did nothing",
          `If none is, remove ${lock}.`,
        );
      }
      rmSync(lock, { force: true });
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

/** Is this a ticket a schedule opened for one slot? (`slotTicketId` is the only thing that makes such ids.) */
export const isSlotTicket = (ticketId: string): boolean => ticketId.startsWith("tk_sched_");

/** The ticket id for a slot: the same slot always maps to the same ticket, so a retry cannot double it. */
export function slotTicketId(sopId: string, slotIso: string): string {
  const key =
    sopId.length <= 80 ? sopId : createHash("sha256").update(sopId).digest("hex").slice(0, 32);
  return `tk_sched_${key}_${slotIso.slice(0, 16).replace(/[-:]/g, "")}`;
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The ticket one due slot opens, under the charter a person bound. Plain data from stored fields. */
export function slotTicket(i: {
  def: SopDefinition;
  run: DueRun;
  charter: Pick<Charter, "id">;
  now: Date;
}): OrgTicket {
  const { def, run } = i;
  const taskType = def.taskTypes.find((t) => t !== "*");
  if (!taskType || !def.schedule) {
    throw new CliError(ExitCode.failure, `${def.id} has no task type or schedule to open work for`);
  }
  const end = nextSlot(def.schedule, new Date(run.slot)).toISOString();
  const minute = (iso: string): string => `${iso.slice(0, 16)}Z`;
  const window = `${minute(run.slot)} to ${minute(end)}`;
  const now = i.now.toISOString();
  return {
    id: slotTicketId(def.id, run.slot),
    charterId: i.charter.id,
    title: clip(`${def.title}: ${minute(run.slot)}`, 200),
    description: [
      `Opened by the schedule "${def.schedule}" of ${def.id}. This ticket is for the slot ${window} (UTC) and nothing outside it.`,
      run.missed > 0
        ? `${run.missed} earlier slot(s) since ${run.previousSlot ? minute(run.previousSlot) : "the last run"} never ran: report them as gaps, do not backfill them.`
        : "No earlier slot was missed.",
    ].join(" "),
    department: def.department,
    taskType,
    stage: "brief",
    status: "open",
    dependsOn: [],
    acceptance: [
      `Covers the window ${window} (UTC) and no other`,
      "Slots that never ran are reported as gaps, not backfilled",
    ],
    evidence: [],
    fixRounds: 0,
    actionClasses: [],
    createdAt: now,
    updatedAt: now,
  };
}
