/** The schedule helper: pure, so every case here is a fixed time and a fixed record. */
import { describe, expect, it } from "vitest";
import {
  SopDefinition,
  dueRuns,
  isValidSchedule,
  nextSlot,
  parseSchedule,
  slotAt,
} from "../src/index";

const at = (iso: string) => new Date(iso);
const iso = (d: Date) => d.toISOString();

describe("parseSchedule", () => {
  it("reads the two forms", () => {
    expect(parseSchedule("every 6h")).toEqual({ kind: "every", ms: 6 * 3_600_000 });
    expect(parseSchedule("every 30m")).toEqual({ kind: "every", ms: 30 * 60_000 });
    expect(parseSchedule(" every 1d ")).toEqual({ kind: "every", ms: 86_400_000 });
    expect(parseSchedule("daily 09:00 UTC")).toEqual({ kind: "daily", minuteOfDay: 540 });
    expect(parseSchedule("daily 23:59 UTC")).toEqual({ kind: "daily", minuteOfDay: 1439 });
  });

  it.each([
    "",
    "every 4m",
    "every 0h",
    "every 6 h",
    "every 6H",
    "every 9999h",
    "every 400d",
    "every -1h",
    "daily 24:00 UTC",
    "daily 09:60 UTC",
    "daily 9:00 UTC",
    "daily 09:00",
    "daily 09:00 PST",
    "* * * * *",
    "weekly",
  ])("refuses %j", (text) => {
    expect(isValidSchedule(text)).toBe(false);
    expect(() => parseSchedule(text)).toThrow(/schedule is/);
  });

  it("refuses anything that is not a string", () => {
    expect(() => parseSchedule(undefined as unknown as string)).toThrow();
    expect(() => parseSchedule(6 as unknown as string)).toThrow();
  });
});

describe("slots", () => {
  it("every 6h is the 00:00, 06:00, 12:00 and 18:00 UTC grid", () => {
    expect(iso(slotAt("every 6h", at("2026-12-01T05:59:59.999Z")))).toBe(
      "2026-12-01T00:00:00.000Z",
    );
    expect(iso(slotAt("every 6h", at("2026-12-01T06:00:00.000Z")))).toBe(
      "2026-12-01T06:00:00.000Z",
    );
    expect(iso(slotAt("every 6h", at("2026-12-01T23:59:00.000Z")))).toBe(
      "2026-12-01T18:00:00.000Z",
    );
    expect(iso(nextSlot("every 6h", at("2026-12-01T06:00:00.000Z")))).toBe(
      "2026-12-01T12:00:00.000Z",
    );
    expect(iso(nextSlot("every 6h", at("2026-12-01T23:00:00.000Z")))).toBe(
      "2026-12-02T00:00:00.000Z",
    );
  });

  it("daily is one slot a day at that time, UTC", () => {
    expect(iso(slotAt("daily 09:00 UTC", at("2026-12-01T08:59:59.000Z")))).toBe(
      "2026-11-30T09:00:00.000Z",
    );
    expect(iso(slotAt("daily 09:00 UTC", at("2026-12-01T09:00:00.000Z")))).toBe(
      "2026-12-01T09:00:00.000Z",
    );
    expect(iso(nextSlot("daily 09:00 UTC", at("2026-12-01T09:00:00.000Z")))).toBe(
      "2026-12-02T09:00:00.000Z",
    );
    expect(iso(slotAt("daily 00:00 UTC", at("2026-12-01T00:00:00.000Z")))).toBe(
      "2026-12-01T00:00:00.000Z",
    );
  });

  it("a slot is never after the time and the next one always is, for any time", () => {
    let x = 12345;
    for (let i = 0; i < 500; i++) {
      x = (x * 1103515245 + 12345) % 2 ** 31;
      const t = new Date(Date.UTC(2026, 0, 1) + x * 977);
      for (const s of ["every 5m", "every 7h", "every 3d", "daily 13:37 UTC"]) {
        expect(slotAt(s, t).getTime()).toBeLessThanOrEqual(t.getTime());
        expect(nextSlot(s, t).getTime()).toBeGreaterThan(t.getTime());
      }
    }
  });

  it("refuses a time that is not a date", () => {
    expect(() => slotAt("every 6h", new Date("nope"))).toThrow(/valid date/);
  });
});

describe("dueRuns", () => {
  const sched = [{ id: "social-listening-digest", schedule: "every 6h" }];

  it("a schedule that never ran is due for the current slot only, with no gap", () => {
    expect(dueRuns(at("2026-12-01T07:15:00Z"), sched, {})).toEqual([
      {
        id: "social-listening-digest",
        slot: "2026-12-01T06:00:00.000Z",
        previousSlot: null,
        missed: 0,
      },
    ]);
  });

  it("is not due again inside the slot it ran for, and is due again at the next one", () => {
    const last = { "social-listening-digest": "2026-12-01T06:00:00.000Z" };
    expect(dueRuns(at("2026-12-01T06:00:00Z"), sched, last)).toEqual([]);
    expect(dueRuns(at("2026-12-01T11:59:59Z"), sched, last)).toEqual([]);
    expect(dueRuns(at("2026-12-01T12:00:00Z"), sched, last)).toMatchObject([
      { slot: "2026-12-01T12:00:00.000Z", previousSlot: "2026-12-01T06:00:00.000Z", missed: 0 },
    ]);
  });

  it("reports the slots that were missed and does not backfill them", () => {
    const last = { "social-listening-digest": "2026-12-01T00:00:00.000Z" };
    // the timer was down for 06:00, 12:00 and 18:00: one run, for 00:00 the next day, 3 gaps
    expect(dueRuns(at("2026-12-02T00:10:00Z"), sched, last)).toEqual([
      {
        id: "social-listening-digest",
        slot: "2026-12-02T00:00:00.000Z",
        previousSlot: "2026-12-01T00:00:00.000Z",
        missed: 3,
      },
    ]);
  });

  it("counts a run by the slot it was for, not by when it happened to start", () => {
    // recorded as 06:00 although it started at 06:40: still not due at 11:00
    const last = { "social-listening-digest": "2026-12-01T06:00:00.000Z" };
    expect(dueRuns(at("2026-12-01T11:00:00Z"), sched, last)).toEqual([]);
    // and a record that is a wall-clock time inside the slot counts for that slot too
    expect(
      dueRuns(at("2026-12-01T11:00:00Z"), sched, {
        "social-listening-digest": "2026-12-01T06:40:00Z",
      }),
    ).toEqual([]);
  });

  it("recording what ran makes a second call in the same slot do nothing", () => {
    const now = at("2026-12-01T13:00:00Z");
    const first = dueRuns(now, sched, {});
    const record = Object.fromEntries(first.map((d) => [d.id, d.slot]));
    expect(dueRuns(now, sched, record)).toEqual([]);
    expect(dueRuns(at("2026-12-01T17:59:59Z"), sched, record)).toEqual([]);
  });

  it("never runs twice for a clock that went back, and runs once for a record that is garbage", () => {
    expect(
      dueRuns(at("2026-12-01T07:00:00Z"), sched, {
        "social-listening-digest": "2027-01-01T00:00:00Z",
      }),
    ).toEqual([]);
    expect(
      dueRuns(at("2026-12-01T07:00:00Z"), sched, { "social-listening-digest": "last tuesday" }),
    ).toMatchObject([{ slot: "2026-12-01T06:00:00.000Z", previousSlot: null, missed: 0 }]);
    // a record for an id called __proto__ or toString is just a missing record
    expect(
      dueRuns(at("2026-12-01T07:00:00Z"), [{ id: "toString", schedule: "every 6h" }], {}),
    ).toHaveLength(1);
  });

  it("handles several schedules, sorted by id, each on its own grid", () => {
    const due = dueRuns(
      at("2026-12-01T09:30:00Z"),
      [
        { id: "b-daily", schedule: "daily 09:00 UTC" },
        { id: "a-hourly", schedule: "every 1h" },
        { id: "c-done", schedule: "every 1d" },
      ],
      { "c-done": "2026-12-01T00:00:00.000Z", "b-daily": "2026-11-29T09:00:00.000Z" },
    );
    expect(due.map((d) => [d.id, d.slot, d.missed])).toEqual([
      ["a-hourly", "2026-12-01T09:00:00.000Z", 0],
      ["b-daily", "2026-12-01T09:00:00.000Z", 1],
    ]);
  });

  it("fails loudly on a schedule it cannot read or an id listed twice", () => {
    const now = at("2026-12-01T09:30:00Z");
    expect(() => dueRuns(now, [{ id: "x", schedule: "whenever" }], {})).toThrow(/schedule is/);
    expect(() =>
      dueRuns(
        now,
        [
          { id: "x", schedule: "every 1h" },
          { id: "x", schedule: "every 2h" },
        ],
        {},
      ),
    ).toThrow(/twice/);
  });
});

describe("a SOP definition's schedule", () => {
  const base = {
    id: "listening",
    title: "Listening",
    version: "0.1.0",
    department: "marketing",
    taskTypes: ["marketing.listening-digest"],
  };
  it("is optional, and must be one the helper can read", () => {
    expect(SopDefinition.parse(base).schedule).toBeUndefined();
    expect(SopDefinition.parse({ ...base, schedule: "every 6h" }).schedule).toBe("every 6h");
    expect(SopDefinition.safeParse({ ...base, schedule: "every 1m" }).success).toBe(false);
    expect(SopDefinition.safeParse({ ...base, schedule: "* * * * *" }).success).toBe(false);
  });
});
