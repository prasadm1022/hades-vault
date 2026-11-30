import type { CompleteFn } from "@hades/skills";
import { describe, expect, it } from "vitest";
import { EvalBoard, MIN_LABELLED_CASES, candidateSubject, employeeSubject } from "../src/evalboard";
import { LearningError } from "../src/errors";
import { createMemoryStore } from "../src/store";
import { DEFAULT_TERMS } from "../src/terms";
import { T0, fakeAudit, fakeClock, fakeIds } from "./helpers";

const TASK = "software-development.lint-fix";
const BRAIN = { name: "employee-brain", version: "1.0.0", body: "Fix lint errors carefully." };

function setup(over: { minLabelled?: number } = {}) {
  const clock = fakeClock();
  const store = createMemoryStore();
  const audit = fakeAudit();
  const board = new EvalBoard({ store, clock, ids: fakeIds(), audit, price: () => 100, ...over });
  const addCases = (n: number, task = TASK) => {
    for (let i = 0; i < n; i++) {
      board.addCase({
        id: `${task}-c${String(i).padStart(3, "0")}`,
        taskType: task,
        input: `solve ${task}-c${String(i).padStart(3, "0")}`,
        checks: [{ type: "contains", value: "OK" }],
        source: "human",
        addedBy: "human_1",
      });
    }
  };
  /** A model that gets the first `n` cases right (answers OK) and the rest wrong. */
  const solves =
    (n: number): CompleteFn =>
    async (req) => {
      const text =
        req.messages[0]?.content[0]?.type === "text"
          ? (req.messages[0].content[0] as { text: string }).text
          : "";
      const idx = Number(/-c(\d+)/.exec(text)?.[1] ?? "999");
      return {
        model: "scripted",
        message: {
          role: "assistant",
          content: [{ type: "text", text: idx < n ? "OK done" : "nope" }],
        },
        stopReason: "end_turn",
        usage: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };
  const run = (
    n: number,
    subject = employeeSubject("emp_1"),
    kind: "adhoc" | "nightly" = "nightly",
  ) =>
    board.run({
      taskType: TASK,
      subject,
      employeeId: "emp_1",
      kind,
      brain: BRAIN,
      complete: solves(n),
    });
  return { clock, store, audit, board, addCases, solves, run };
}

describe("held-out cases", () => {
  it("tracks labelled cases per task type and counts for graduation only from 30", () => {
    const { board, addCases } = setup();
    addCases(MIN_LABELLED_CASES - 1);
    expect(board.labelledCount(TASK)).toBe(29);
    expect(board.countsForGraduation(TASK)).toBe(false);
    addCases(1, "ops.general");
    expect(board.countsForGraduation(TASK)).toBe(false);
    board.addCase({
      id: "extra",
      taskType: TASK,
      input: "x",
      checks: [{ type: "contains", value: "OK" }],
      source: "company",
      addedBy: "human_1",
    });
    expect(board.countsForGraduation(TASK)).toBe(true);
    expect(board.countsForGraduation("ops.general")).toBe(false);
  });

  it("refuses a duplicate id and an invalid case", () => {
    const { board, addCases } = setup();
    addCases(1);
    expect(() => addCases(1)).toThrow(/already exists/);
    expect(() =>
      board.addCase({ taskType: TASK, input: "", checks: [], source: "human", addedBy: "h" }),
    ).toThrow();
  });

  it("keeps a run that fed a candidate out of the held-out set", () => {
    const { board, store } = setup();
    store.candidates.put({
      id: "cand_1",
      kind: "skill",
      taskType: TASK,
      name: "x-abc",
      level: "quarantine",
      status: "quarantine",
      clusterKey: "a".repeat(64),
      signature: ["a", "b"],
      sourceTraceIds: ["trace_used"],
      employeeIds: [],
      grantLayer: [],
      scan: { decision: "allow", rules: [] },
      omittedFragments: 0,
      createdAt: T0,
      updatedAt: T0,
    });
    const make = (fromTraceId: string) =>
      board.addCase({
        taskType: TASK,
        input: "i",
        checks: [{ type: "contains", value: "OK" }],
        source: "human",
        addedBy: "h",
        fromTraceId,
      });
    expect(() => make("trace_used")).toThrow(/cannot be a held-out case/);
    expect(make("trace_fresh").fromTraceId).toBe("trace_fresh");
  });

  it("takes a teacher-verified case only when the terms gate allows that teacher", () => {
    const { board } = setup();
    const base = {
      taskType: TASK,
      input: "i",
      checks: [{ type: "contains" as const, value: "OK" }],
      source: "teacher-verified" as const,
      addedBy: "h",
    };
    expect(() => board.addCase(base)).toThrow(/needs the executor/);
    expect(() =>
      board.addCase({
        ...base,
        provenance: { kind: "teacher", provider: "claude-code", plan: "api", model: "m" },
      }),
    ).toThrow(/counsel has not approved/);
    expect(
      board.addCase({
        ...base,
        provenance: {
          kind: "specialist",
          provider: "open-weight",
          plan: "self-hosted",
          model: "m",
        },
      }).source,
    ).toBe("teacher-verified");
    const approved = new EvalBoard({
      store: createMemoryStore(),
      clock: fakeClock(),
      ids: fakeIds(),
      terms: DEFAULT_TERMS.withApproval({
        provider: "codex",
        plan: "api",
        approvedAt: "2026-12-05T00:00:00.000Z",
        ref: "memo",
      }),
    });
    expect(
      approved.addCase({
        ...base,
        provenance: { kind: "teacher", provider: "codex", plan: "api", model: "m" },
      }).id,
    ).toMatch(/^case_/);
  });

  it("separates the golden subset", () => {
    const { board, addCases } = setup();
    addCases(3);
    board.addCase({
      id: "gold",
      taskType: TASK,
      input: "solve gold-c000",
      checks: [{ type: "contains", value: "OK" }],
      source: "human",
      golden: true,
      addedBy: "h",
    });
    expect(board.cases(TASK, { golden: true }).map((c) => c.id)).toEqual(["gold"]);
    expect(board.cases(TASK)).toHaveLength(4);
  });
});

describe("scores and regression alarms", () => {
  it("records a score with the labelled count and the metered cost", async () => {
    const { addCases, run, board } = setup();
    addCases(40);
    const { score } = await run(34);
    expect(score).toMatchObject({
      taskType: TASK,
      subject: "employee:emp_1",
      kind: "nightly",
      total: 40,
      passed: 34,
      labelledCases: 40,
      costUsdMicros: 4000,
    });
    expect(board.latest("employee:emp_1", TASK)?.id).toBe(score.id);
    expect(board.history("employee:emp_1", TASK)).toHaveLength(1);
  });

  it("raises no alarm on the first score, on a rise, or on a drop of exactly 5 points", async () => {
    const { addCases, run, clock } = setup();
    addCases(100);
    expect((await run(90)).alarm).toBeUndefined();
    clock.advance(1000);
    expect((await run(95)).alarm).toBeUndefined();
    clock.advance(1000);
    // 95 -> 90 is exactly 5 points.
    expect((await run(90)).alarm).toBeUndefined();
  });

  it("raises an alarm on a drop larger than 5 points, and names both scores", async () => {
    const { addCases, run, clock, board, audit } = setup();
    addCases(100);
    const first = await run(90);
    clock.advance(1000);
    const second = await run(84);
    expect(second.alarm).toMatchObject({
      status: "open",
      previousBp: 9000,
      currentBp: 8400,
      dropBp: 600,
      previousScoreId: first.score.id,
      currentScoreId: second.score.id,
      employeeId: "emp_1",
    });
    expect(board.openAlarms({ employeeId: "emp_1" })).toHaveLength(1);
    expect(audit.entries.some((e) => e.action === "learning.eval.regression")).toBe(true);
    board.acknowledge(second.alarm!.id, "human_1");
    expect(board.openAlarms({ employeeId: "emp_1" })).toEqual([]);
  });

  it("compares in integers: exactly 5 points is no alarm, 5 points and a hair is", async () => {
    const { store, board, clock, addCases, solves } = setup();
    addCases(600);
    const seed = (subject: string) =>
      store.scores.put({
        id: `seed_${subject}`,
        taskType: TASK,
        subject,
        kind: "nightly",
        at: T0,
        total: 600,
        passed: 400,
        labelledCases: 600,
        costUsdMicros: 0,
        model: "m",
      });
    seed("a");
    seed("b");
    clock.advance(1000);
    const score = (subject: string, n: number) =>
      board.run({ taskType: TASK, subject, kind: "nightly", brain: BRAIN, complete: solves(n) });
    // 400/600 to 370/600 is 30/600 = exactly 5 points. 369/600 is 5.17 points.
    expect((await score("a", 370)).alarm).toBeUndefined();
    const over = await score("b", 369);
    expect(over.alarm).toMatchObject({ previousBp: 6667, currentBp: 6150 });
  });

  it("keeps subjects separate: another employee's score is not a baseline", async () => {
    const { addCases, run, clock } = setup();
    addCases(100);
    await run(95, employeeSubject("emp_1"));
    clock.advance(1000);
    expect((await run(50, employeeSubject("emp_2"))).alarm).toBeUndefined();
    expect((await run(50, candidateSubject("cand_1"))).alarm).toBeUndefined();
  });

  it("does not run without cases", async () => {
    const { run } = setup();
    await expect(run(1)).rejects.toThrow(LearningError);
    await expect(run(1)).rejects.toThrow(/no held-out cases/);
  });
});

describe("nightly regression", () => {
  it("re-scores every target, alarms the one that regressed and reports the one that could not run", async () => {
    const { addCases, solves, board, clock } = setup();
    addCases(100);
    const targets = [
      { employeeId: "emp_1", taskType: TASK, brain: BRAIN, complete: solves(95) },
      { employeeId: "emp_2", taskType: TASK, brain: BRAIN, complete: solves(95) },
      { employeeId: "emp_3", taskType: "ops.general", brain: BRAIN, complete: solves(95) },
    ];
    const first = await board.nightly(targets);
    expect(first.map((o) => [o.employeeId, o.score?.passed, o.error ? "error" : "ok"])).toEqual([
      ["emp_1", 95, "ok"],
      ["emp_2", 95, "ok"],
      ["emp_3", undefined, "error"],
    ]);
    clock.advance(86_400_000);
    const second = await board.nightly([
      { ...targets[0]!, complete: solves(80) },
      { ...targets[1]!, complete: solves(95) },
    ]);
    expect(second.map((o) => Boolean(o.alarm))).toEqual([true, false]);
    expect(board.openAlarms({ taskType: TASK }).map((a) => a.employeeId)).toEqual(["emp_1"]);
  });
});
