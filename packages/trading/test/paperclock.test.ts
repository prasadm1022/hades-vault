import { describe, expect, it } from "vitest";
import {
  PaperClock,
  PaperClockError,
  cleanDayFailures,
  daysFromReplay,
  observeBrokerDay,
  replay,
  verifyPaperDay,
  type PaperClockErrorCode,
  type PaperDayFactsInput,
  type Strategy,
} from "../src/index";
import { WEEK_ROWS, aaplData, brokerConfig, dayBar, entry, facts, makeBroker } from "./helpers";

/** A record as plain JSON, edited by the tests. */
type Rec = Record<string, unknown>;

const refuses = (fn: () => unknown, code: PaperClockErrorCode): void => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(PaperClockError);
    expect((e as PaperClockError).code).toBe(code);
    return;
  }
  throw new Error(`expected PaperClockError ${code}, nothing was thrown`);
};

describe("what makes a day clean", () => {
  const parse = (over: Partial<PaperDayFactsInput> = {}) => {
    const c = new PaperClock();
    const rec = c.record(facts("2024-03-01", over));
    return rec;
  };

  it("a day with data, no bypass, no gap, no kill and reconciled books is clean", () => {
    const rec = parse();
    expect(rec).toMatchObject({ day: "2024-03-01", clean: true, failures: [] });
    expect(rec?.digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("each rule on its own makes a day not clean, and says which", () => {
    expect(parse({ riskGateBypasses: 1 })?.failures).toEqual(["RISK_GATE_BYPASS"]);
    expect(parse({ dataGaps: 1 })?.failures).toEqual(["DATA_GAP"]);
    expect(parse({ killEvents: 1 })?.failures).toEqual(["KILL_EVENT"]);
    expect(
      parse({ reconciled: false, reconciliationProblems: ["cash 1 != ledger 2"] })?.failures,
    ).toEqual(["NOT_RECONCILED"]);
    for (const rec of [
      parse({ riskGateBypasses: 3 }),
      parse({ dataGaps: 2 }),
      parse({ killEvents: 5 }),
      parse({ reconciled: false }),
    ]) {
      expect(rec?.clean).toBe(false);
    }
  });

  it("several broken rules are all listed, in a fixed order", () => {
    const rec = parse({
      riskGateBypasses: 1,
      dataGaps: 1,
      killEvents: 1,
      reconciled: false,
      steps: 0,
    });
    expect(rec?.failures).toEqual([
      "NO_SESSION",
      "DATA_GAP",
      "RISK_GATE_BYPASS",
      "KILL_EVENT",
      "NOT_RECONCILED",
    ]);
  });

  it("the daily loss halt and rejected orders are limits working: they do not spoil a day", () => {
    // They are not part of the facts at all, so no value of any fact can mean "the limit fired".
    expect(Object.keys(facts("2024-03-01")).sort()).toEqual(
      ["day", "dataGaps", "killEvents", "reconciled", "riskGateBypasses", "steps"].sort(),
    );
  });

  it("a day with no data and no missing data is not a session: it is not counted at all", () => {
    const c = new PaperClock();
    expect(c.record(facts("2024-03-02", { steps: 0 }))).toBeUndefined(); // a Saturday, say
    expect(c.records()).toEqual([]);
    expect(c.summary().days).toBe(0);
  });

  it("a day when data was missing and the engine saw nothing is a failed session, not a holiday", () => {
    const c = new PaperClock();
    const rec = c.record(facts("2024-03-04", { steps: 0, dataGaps: 1 }));
    expect(rec?.clean).toBe(false);
    expect(rec?.failures).toEqual(["NO_SESSION", "DATA_GAP"]);
    expect(rec).toBeDefined();
    if (rec) expect(cleanDayFailures(rec.facts)).toEqual(rec.failures);
  });
});

describe("counting clean days", () => {
  it("counts clean days, the current streak and the longest one", () => {
    const c = new PaperClock();
    const days = ["01", "04", "05", "06", "07", "08", "11"];
    // 1 clean, 4 clean, 5 clean, 6 NOT clean, 7 clean, 8 clean, 11 clean
    for (const d of days) c.record(facts(`2024-03-${d}`, d === "06" ? { killEvents: 1 } : {}));
    expect(c.summary()).toMatchObject({
      days: 7,
      cleanDays: 6,
      uncleanDays: 1,
      currentStreak: 3, // 7, 8, 11
      longestStreak: 3,
      firstDay: "2024-03-01",
      lastDay: "2024-03-11",
      streakStart: "2024-03-07",
    });
  });

  it("an unclean latest day ends the streak", () => {
    const c = new PaperClock();
    c.record(facts("2024-03-01"));
    c.record(facts("2024-03-04"));
    c.record(facts("2024-03-05", { reconciled: false }));
    expect(c.summary()).toMatchObject({
      cleanDays: 2,
      currentStreak: 0,
      longestStreak: 2,
      streakStart: null,
    });
  });

  it("an empty clock has nothing", () => {
    expect(new PaperClock().summary()).toMatchObject({
      days: 0,
      cleanDays: 0,
      currentStreak: 0,
      firstDay: null,
      lastDay: null,
    });
  });

  it("days go in once, in order: a day cannot be recorded twice or taken back", () => {
    const c = new PaperClock();
    c.record(facts("2024-03-05"));
    refuses(() => c.record(facts("2024-03-05")), "DAY_ORDER");
    refuses(() => c.record(facts("2024-03-04")), "DAY_ORDER");
    // A non-session day still holds its place, so it cannot be recorded again later as a session.
    c.record(facts("2024-03-09", { steps: 0 }));
    refuses(() => c.record(facts("2024-03-08")), "DAY_ORDER");
    expect(c.records()).toHaveLength(1);
  });

  it("refuses facts that are not facts", () => {
    const bad: unknown[] = [
      null,
      "2024-03-01",
      { ...facts("2024-03-01"), extra: 1 },
      { ...facts("2024-03-01"), steps: -1 },
      { ...facts("2024-03-01"), steps: 1.5 },
      { ...facts("2024-03-01"), reconciled: "yes" },
      { ...facts("2024-03-01"), day: "2024-3-1" },
      { ...facts("2024-03-01"), day: "2024-02-30" },
      { ...facts("2024-03-01"), dataGaps: undefined },
      { ...facts("2024-03-01"), reconciliationProblems: Array.from({ length: 11 }, () => "x") },
    ];
    for (const b of bad) refuses(() => new PaperClock().record(b), "BAD_FACTS");
  });

  it("records are frozen and the list is a copy", () => {
    const c = new PaperClock();
    c.record(facts("2024-03-01"));
    const list = c.records() as unknown as unknown[];
    expect(Object.isFrozen(list[0])).toBe(true);
    expect(() => list.push(1)).toThrow(TypeError);
    expect(c.records()).toHaveLength(1);
  });
});

describe("a record cannot claim more than its facts", () => {
  const c = new PaperClock();
  const rec = c.record(facts("2024-03-01", { dataGaps: 1 }));
  const json = (): Rec => JSON.parse(JSON.stringify(rec)) as Rec;

  it("accepts its own record, even after a JSON round trip", () => {
    expect(verifyPaperDay(json())).toEqual(rec);
  });

  it("refuses a flipped flag, a trimmed failure list, edited facts, a new digest or a stray key", () => {
    const edits: ((r: Rec) => void)[] = [
      (r) => (r["clean"] = true),
      (r) => (r["failures"] = []),
      (r) => ((r["facts"] as Rec)["dataGaps"] = 0),
      (r) => ((r["facts"] as Rec)["reconciled"] = false),
      (r) => (r["digest"] = "0".repeat(64)),
      (r) => delete r["digest"],
      (r) => (r["extra"] = 1),
      (r) => (r["day"] = "2024-03-02"),
    ];
    for (const edit of edits) {
      const r = json();
      edit(r);
      expect(verifyPaperDay(r)).toBeUndefined();
    }
    expect(verifyPaperDay(null)).toBeUndefined();
    expect(verifyPaperDay("clean")).toBeUndefined();
  });
});

describe("facts from a live paper broker", () => {
  it("reads bypasses, kills and reconciliation from the broker itself", () => {
    const { broker, clock } = makeBroker();
    const bar = dayBar("2024-01-02", "100.00", "102.00", "99.00", "101.00");
    broker.submit(entry("b", "buy", "5", "90.00"));
    clock.set(bar.closeTs);
    broker.processBars([{ symbol: "AAPL", bar }]);
    const day = "2024-01-02";
    const clean = observeBrokerDay(broker, { day, steps: 1, dataGaps: 0 });
    expect(clean).toMatchObject({ riskGateBypasses: 0, killEvents: 0, reconciled: true });
    expect(cleanDayFailures(clean)).toEqual([]);

    broker.kill("operator pressed the switch");
    const killed = observeBrokerDay(broker, { day, steps: 1, dataGaps: 0 });
    expect(killed.killEvents).toBe(1);
    expect(cleanDayFailures(killed)).toEqual(["KILL_EVENT"]);
    // A kill on another day is not charged to this one.
    expect(observeBrokerDay(broker, { day: "2024-01-03", steps: 1, dataGaps: 0 }).killEvents).toBe(
      0,
    );
  });

  it("counts only bypasses since the end of the previous day", () => {
    const { broker } = makeBroker();
    expect(
      observeBrokerDay(broker, { day: "2024-01-01", steps: 1, dataGaps: 0, bypassesBefore: 0 })
        .riskGateBypasses,
    ).toBe(0);
    // The broker has none, so even a "before" above zero cannot make a negative count.
    expect(
      observeBrokerDay(broker, { day: "2024-01-01", steps: 1, dataGaps: 0, bypassesBefore: 4 })
        .riskGateBypasses,
    ).toBe(0);
  });
});

describe("facts from a replay", () => {
  const idle: Strategy = { id: "idle", onBars: () => [] };
  const roundTrip: Strategy = {
    id: "round-trip",
    onBars: (ctx) =>
      ctx.step === 2
        ? [{ order: entry("b", "buy", "10", "90.00") }]
        : ctx.step === 4
          ? [
              {
                order: {
                  idempotencyKey: "s",
                  symbol: "AAPL",
                  side: "sell",
                  type: "market",
                  qty: "10",
                },
              },
            ]
          : [],
  };

  it("gives a clean day for every session of a clean run", async () => {
    const r = await replay({ broker: brokerConfig(), data: aaplData(), strategy: roundTrip });
    const days = daysFromReplay(r);
    expect(days.map((d) => d.day)).toEqual([
      "2024-01-01",
      "2024-01-02",
      "2024-01-03",
      "2024-01-04",
      "2024-01-05",
    ]);
    const c = new PaperClock();
    c.recordAll(days);
    expect(c.summary()).toMatchObject({
      days: 5,
      cleanDays: 5,
      currentStreak: 5,
      longestStreak: 5,
    });
  });

  it("a day the feed missed is a failed session and breaks the streak", async () => {
    const data = aaplData(WEEK_ROWS.filter((r) => !r.startsWith("2024-01-03")));
    const r = await replay({ broker: brokerConfig(), data, strategy: idle, allowDataGaps: true });
    const days = daysFromReplay(r);
    expect(days.find((d) => d.day === "2024-01-03")).toMatchObject({ steps: 0, dataGaps: 1 });
    const c = new PaperClock();
    c.recordAll(days);
    expect(c.summary()).toMatchObject({
      days: 5,
      cleanDays: 4,
      uncleanDays: 1,
      currentStreak: 2,
      longestStreak: 2,
    });
    expect(c.records()[2]?.failures).toEqual(["NO_SESSION", "DATA_GAP"]);
  });

  it("a bypass or a reconciliation failure anywhere taints every day of the run", async () => {
    const r = await replay({ broker: brokerConfig(), data: aaplData(), strategy: roundTrip });
    const bypassed = daysFromReplay({ ...r, gateBypasses: 1 });
    expect(bypassed.every((d) => d.riskGateBypasses === 1)).toBe(true);
    const broken = daysFromReplay({
      ...r,
      reconciliation: { ok: false, problems: ["cash 1 != ledger 2"] },
    });
    expect(
      broken.every((d) => !d.reconciled && d.reconciliationProblems[0] === "cash 1 != ledger 2"),
    ).toBe(true);
    const c = new PaperClock();
    c.recordAll([...bypassed]);
    expect(c.summary()).toMatchObject({ cleanDays: 0, currentStreak: 0 });
  });

  it("counts kill events on the day they happened", async () => {
    const r = await replay({ broker: brokerConfig(), data: aaplData(), strategy: idle });
    const killed = {
      ...r,
      events: [
        ...r.events,
        {
          seq: 99,
          ts: "2024-01-04T10:00:00.000Z",
          day: "2024-01-03",
          type: "kill" as const,
          detail: "test",
        },
      ],
    };
    const days = daysFromReplay(killed);
    expect(days.filter((d) => d.killEvents > 0).map((d) => d.day)).toEqual(["2024-01-03"]);
  });
});
