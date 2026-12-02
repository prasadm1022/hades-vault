/**
 * When recurring work is due. Pure: no clock, no files, no timers, no cron library. The caller
 * (`hades schedule run-due`, started by the user's cron or systemd timer) passes the time and the
 * record of what already ran, and acts on the answer.
 *
 * Two forms, both in UTC so that a slot means the same thing on every machine:
 *
 *   every 6h          slots on a fixed grid since 00:00 UTC (00:00, 06:00, 12:00, 18:00). `m`, `h`, `d`.
 *   daily 09:00 UTC   one slot a day at that time.
 *
 * A slot is the start of a period. A schedule is due when the current slot has not run. Nothing is
 * backfilled: if the timer was down for three slots, the answer is one run for the current slot and
 * a count of the slots that were missed, so the work can report the gap instead of inventing it.
 * The record holds the slot that last ran, not the time it ran, so a run that started late still
 * counts for its slot and running twice inside one slot does nothing the second time.
 */
import { fail } from "./errors";

export type Schedule = { kind: "every"; ms: number } | { kind: "daily"; minuteOfDay: number };

const EVERY = /^every (\d{1,4})([mhd])$/;
const DAILY = /^daily ([01]\d|2[0-3]):([0-5]\d) UTC$/;
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const DAY_MS = UNIT_MS.d;
/** Nothing here fires more often than this, so a typo cannot open a ticket a minute. */
export const MIN_INTERVAL_MS = 5 * UNIT_MS.m;
const MAX_INTERVAL_MS = 366 * DAY_MS;

/** Parses a schedule; throws an `OrgError` (`invalid-input`) naming the accepted forms. */
export function parseSchedule(text: string): Schedule {
  const t = typeof text === "string" ? text.trim() : "";
  const every = EVERY.exec(t);
  if (every) {
    const ms = Number(every[1]) * UNIT_MS[every[2] as keyof typeof UNIT_MS];
    if (ms >= MIN_INTERVAL_MS && ms <= MAX_INTERVAL_MS) return { kind: "every", ms };
  }
  const daily = DAILY.exec(t);
  if (daily) return { kind: "daily", minuteOfDay: Number(daily[1]) * 60 + Number(daily[2]) };
  return fail(
    "invalid-input",
    'a schedule is "every <n>m|h|d" (at least 5 minutes, at most a year) or "daily HH:MM UTC"',
  );
}

export function isValidSchedule(text: string): boolean {
  try {
    parseSchedule(text);
    return true;
  } catch {
    return false;
  }
}

const parsed = (s: string | Schedule): Schedule => (typeof s === "string" ? parseSchedule(s) : s);

function time(d: Date): number {
  const t = d.getTime();
  if (!Number.isFinite(t)) return fail("invalid-input", "the time is not a valid date");
  return t;
}

/** The start of the latest slot that is not after `at`. */
export function slotAt(schedule: string | Schedule, at: Date): Date {
  const s = parsed(schedule);
  const t = time(at);
  if (s.kind === "every") return new Date(Math.floor(t / s.ms) * s.ms);
  const day = Math.floor(t / DAY_MS) * DAY_MS;
  const today = day + s.minuteOfDay * UNIT_MS.m;
  return new Date(today <= t ? today : today - DAY_MS);
}

/** The start of the first slot after `at`. */
export function nextSlot(schedule: string | Schedule, at: Date): Date {
  const s = parsed(schedule);
  return new Date(slotAt(s, at).getTime() + (s.kind === "every" ? s.ms : DAY_MS));
}

export interface ScheduleEntry {
  id: string;
  schedule: string;
}

export interface DueRun {
  id: string;
  /** Start of the slot this run is for, as an ISO time. The record to keep. */
  slot: string;
  /** The slot that last ran, or null when this schedule has never run. */
  previousSlot: string | null;
  /** Whole slots between the previous one and this one that never ran. Reported, never backfilled. */
  missed: number;
}

/**
 * The schedules whose current slot has not run, sorted by id. `lastRuns` maps an id to the slot
 * that last ran (an ISO time). A schedule that has never run is due for the current slot only. A
 * record in the future (the clock went back) or one that is not a date makes nothing run twice:
 * the first waits for the clock to catch up, the second counts as never run, for one slot only.
 */
export function dueRuns(
  now: Date,
  entries: readonly ScheduleEntry[],
  lastRuns: Readonly<Record<string, string>>,
): DueRun[] {
  const seen = new Set<string>();
  const due: DueRun[] = [];
  for (const e of entries) {
    if (seen.has(e.id)) fail("invalid-input", `schedule id ${e.id} is listed twice`);
    seen.add(e.id);
    const s = parseSchedule(e.schedule);
    const current = slotAt(s, now).getTime();
    const raw = Object.hasOwn(lastRuns, e.id) ? Date.parse(lastRuns[e.id] as string) : NaN;
    if (!Number.isFinite(raw)) {
      due.push({ id: e.id, slot: new Date(current).toISOString(), previousSlot: null, missed: 0 });
      continue;
    }
    const last = slotAt(s, new Date(raw)).getTime();
    if (last >= current) continue;
    const period = s.kind === "every" ? s.ms : DAY_MS;
    due.push({
      id: e.id,
      slot: new Date(current).toISOString(),
      previousSlot: new Date(last).toISOString(),
      missed: Math.max(0, Math.round((current - last) / period) - 1),
    });
  }
  return due.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
