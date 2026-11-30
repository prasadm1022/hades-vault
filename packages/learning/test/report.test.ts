import { describe, expect, it } from "vitest";
import { buildDependenceReport, generateReport, renderJson, renderMarkdown } from "../src/report";
import { createMemoryStore } from "../src/store";
import { T0, fakeClock } from "./helpers";

const TASK = "software-development.lint-fix";

function seed() {
  const clock = fakeClock("2026-12-31T23:00:00.000Z");
  const store = createMemoryStore();
  let n = 0;
  const trace = (over: {
    kind: "teacher" | "specialist" | "own";
    outcome?: "success" | "failure";
    cost: number;
    at?: string;
    taskType?: string;
  }) =>
    store.traces.put({
      id: `trace_${++n}`,
      runId: `run_${n}`,
      employeeId: "emp_1",
      taskType: over.taskType ?? TASK,
      executorKind: over.kind,
      provider: "p",
      plan: "x",
      model: "m",
      outcome: over.outcome ?? "success",
      tainted: false,
      trainingAllowed: true,
      contentWithheld: false,
      costUsdMicros: over.cost,
      startedAt: over.at ?? "2026-12-10T10:00:00.000Z",
      endedAt: over.at ?? "2026-12-10T10:00:00.000Z",
      recordedAt: T0,
      retainUntil: "2027-06-01T00:00:00.000Z",
      sealed: "x",
    });
  // December: teacher 4 runs (3 pass) costing 4,000,000 micros, own 6 runs (6 pass) costing 600,000.
  for (let i = 0; i < 4; i++)
    trace({ kind: "teacher", outcome: i < 3 ? "success" : "failure", cost: 1_000_000 });
  for (let i = 0; i < 6; i++) trace({ kind: "own", cost: 100_000 });
  // Outside the month: ignored.
  trace({ kind: "teacher", cost: 9_999_999, at: "2026-11-30T23:59:59.000Z" });
  trace({ kind: "teacher", cost: 9_999_999, at: "2027-01-01T00:00:00.000Z" });
  // A second task type that only the teacher does.
  trace({ kind: "teacher", cost: 500_000, taskType: "ops.general" });
  const spend = (
    category: "review" | "judge" | "audit" | "execution",
    usdMicros: number,
    at = "2026-12-12T00:00:00.000Z",
    taskType = TASK,
  ) => store.spend.put({ id: `spend_${++n}`, category, taskType, usdMicros, at });
  spend("review", 250_000);
  spend("judge", 70_000);
  spend("audit", 30_000);
  spend("execution", 5_000_000); // not review spend
  spend("review", 999, "2026-11-15T00:00:00.000Z");
  for (const [emp, level] of [
    ["emp_1", "G2"],
    ["emp_2", "G0"],
    ["emp_3", "G2"],
  ] as const) {
    store.graduations.put({
      id: `${emp}:${TASK}`,
      employeeId: emp,
      taskType: TASK,
      level,
      since: T0,
      sampleCounter: 0,
      history: [],
    });
  }
  return { clock, store };
}

describe("teacher dependence report", () => {
  it("counts runs, cost, pass rate and graduation per task type for the month", () => {
    const { clock, store } = seed();
    const r = buildDependenceReport(store, clock, "2026-12");
    expect(r.taskTypes.map((t) => t.taskType)).toEqual(["ops.general", TASK]);
    const lint = r.taskTypes.find((t) => t.taskType === TASK)!;
    expect(lint.runs).toEqual({ teacher: 4, specialist: 0, own: 6, total: 10 });
    expect(lint.teacherRunShareBp).toBe(4000);
    // 4,000,000 of 4,600,000 micros.
    expect(lint.teacherCostShareBp).toBe(8696);
    expect(lint.executionCost.teacher).toEqual({
      amountMinor: "4000000",
      currency: "USD",
      scale: 6,
    });
    expect(lint.executionCost.total.amountMinor).toBe("4600000");
    expect(lint.passRateBp).toEqual({ teacher: 7500, specialist: null, own: 10000 });
    expect(lint.graduation).toEqual({ G0: 1, G1: 0, G2: 2, G3: 0 });
    expect(r.totals.runs.total).toBe(11);
    expect(r.totals.executionCost.total.amountMinor).toBe("5100000");
  });

  it("meters review, judge and audit spend separately from execution", () => {
    const { clock, store } = seed();
    const lint = buildDependenceReport(store, clock, "2026-12").taskTypes.find(
      (t) => t.taskType === TASK,
    )!;
    expect(lint.reviewSpend).toEqual({
      review: { amountMinor: "250000", currency: "USD", scale: 6 },
      judge: { amountMinor: "70000", currency: "USD", scale: 6 },
      audit: { amountMinor: "30000", currency: "USD", scale: 6 },
      total: { amountMinor: "350000", currency: "USD", scale: 6 },
    });
    // The execution-category spend record and the November review record are in neither.
    expect(lint.executionCost.total.amountMinor).toBe("4600000");
  });

  it("renders Markdown and JSON from the same report", () => {
    const { clock, store } = seed();
    const { report, markdown, json } = generateReport(store, clock, "2026-12");
    expect(JSON.parse(json)).toEqual(JSON.parse(renderJson(report)));
    expect(markdown).toBe(renderMarkdown(report));
    expect(markdown).toMatch(/^# Teacher dependence, 2026-12/);
    expect(markdown).toContain(
      "| software-development.lint-fix | 4 / 0 / 6 | 40.0% | 86.9% | 75.0% / 100.0% | 1 / 0 / 2 / 0 |",
    );
    expect(markdown).toContain("## Review spend (metered separately)");
    expect(markdown).toContain(
      "| software-development.lint-fix | $0.250000 | $0.070000 | $0.030000 | $0.350000 |",
    );
    expect(markdown).toContain("| **All** | $4.500000 | $0.000000 | $0.600000 | $5.100000 |");
  });

  it("carries money as strings and rates as integers, never floats", () => {
    const { clock, store } = seed();
    const walk = (v: unknown, path: string): void => {
      if (typeof v === "number") expect(Number.isInteger(v), `${path} is ${v}`).toBe(true);
      else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
      else if (v && typeof v === "object")
        for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
    };
    const parsed = JSON.parse(generateReport(store, clock, "2026-12").json);
    walk(parsed, "$");
    expect(typeof parsed.totals.executionCost.total.amountMinor).toBe("string");
  });

  it("is deterministic and handles an empty month and a bad period", () => {
    const { clock, store } = seed();
    expect(generateReport(store, clock, "2026-12").json).toBe(
      generateReport(store, clock, "2026-12").json,
    );
    const empty = buildDependenceReport(createMemoryStore(), clock, "2026-02");
    expect(empty.taskTypes).toEqual([]);
    expect(empty.totals.runs.total).toBe(0);
    expect(empty.totals.teacherRunShareBp).toBe(0);
    expect(renderMarkdown(empty)).toContain("Overall the teacher did 0.0% of runs");
    expect(() => buildDependenceReport(store, clock, "2026-13")).toThrow(/YYYY-MM/);
    expect(() => buildDependenceReport(store, clock, "December")).toThrow(/YYYY-MM/);
  });
});
