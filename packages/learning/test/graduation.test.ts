import type { CompleteFn } from "@hades/skills";
import { describe, expect, it } from "vitest";
import { EvalBoard, employeeSubject } from "../src/evalboard";
import {
  ASSISTED_RUNS,
  GraduationManager,
  REVIEW_EVERY,
  SHADOW_RUNS,
  defaultTaskClasses,
  tierFor,
  type LevelPort,
  type RunInput,
} from "../src/graduation";
import { createMemoryStore } from "../src/store";
import { T0, fakeAudit, fakeClock, fakeIds } from "./helpers";

const TASK = "software-development.lint-fix";
const DAY = 86_400_000;
const BRAIN = { name: "own-brain", version: "1.0.0", body: "Fix lint errors." };

function setup(opts: { cases?: number; failLevels?: boolean } = {}) {
  const clock = fakeClock();
  const ids = fakeIds();
  const store = createMemoryStore();
  const audit = fakeAudit();
  const board = new EvalBoard({ store, clock, ids });
  const n = opts.cases ?? 40;
  for (let i = 0; i < n; i++) {
    const id = `case-c${String(i).padStart(3, "0")}`;
    board.addCase({
      id,
      taskType: TASK,
      input: `solve ${id}`,
      checks: [{ type: "contains", value: "OK" }],
      source: "human",
      addedBy: "human_1",
    });
  }
  const written: [string, string, string][] = [];
  const levels: LevelPort = {
    set: (e, t, l) => {
      if (opts.failLevels) throw new Error("org store down");
      written.push([e, t, l]);
    },
  };
  const gm = new GraduationManager({ store, board, clock, ids, audit, levels });

  const solves =
    (k: number): CompleteFn =>
    async (req) => {
      const b = req.messages[0]?.content[0];
      const text = b && b.type === "text" ? b.text : "";
      const idx = Number(/-c(\d+)/.exec(text)?.[1] ?? "999");
      return {
        model: "scripted",
        message: { role: "assistant", content: [{ type: "text", text: idx < k ? "OK" : "no" }] },
        stopReason: "end_turn",
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };
  const heldOut = (emp: string, passed: number) =>
    board.run({
      taskType: TASK,
      subject: employeeSubject(emp),
      employeeId: emp,
      kind: "graduation",
      brain: BRAIN,
      complete: solves(passed),
    });
  const feed = async (
    n: number,
    input: Partial<RunInput> & Pick<RunInput, "employeeId" | "mode">,
    each?: (i: number) => Partial<RunInput>,
  ) => {
    let last;
    for (let i = 0; i < n; i++) {
      last = await gm.recordRun({
        taskType: TASK,
        passed: true,
        costUsdMicros: 100,
        ...input,
        ...(each ? each(i) : {}),
      });
    }
    return last!;
  };
  /** A teacher baseline: `passed` of `n` passing, at a cost per run. */
  const teacher = (n: number, passed: number, cost = 1000) =>
    feed(n, { employeeId: "teacher_pool", mode: "teacher", costUsdMicros: cost }, (i) => ({
      passed: i < passed,
    }));
  const shadow = (emp: string, n: number, bp: number) =>
    feed(n, { employeeId: emp, mode: "shadow", planAgreementBp: bp });
  const seed = (emp: string, level: "G1" | "G2" | "G3", sinceIso = T0) =>
    store.graduations.put({
      id: `${emp}:${TASK}`,
      employeeId: emp,
      taskType: TASK,
      level,
      since: sinceIso,
      sampleCounter: 0,
      history: [],
    });
  const atG1 = async (emp: string) => {
    await heldOut(emp, 36);
    await shadow(emp, SHADOW_RUNS, 9000);
    expect(gm.levelOf(emp, TASK)).toBe("G1");
  };
  return { clock, store, board, gm, audit, written, heldOut, feed, teacher, shadow, seed, atG1 };
}

describe("tiers and review rates", () => {
  it("gives the teacher G0 and the employee's own brain from G1", () => {
    expect(["G0", "G1", "G2", "G3"].map((l) => tierFor(l as "G0"))).toEqual([
      "teacher",
      "own",
      "own",
      "own",
    ]);
    expect(REVIEW_EVERY).toEqual({ G0: 1, G1: 1, G2: 5, G3: 20 });
  });

  it("starts everyone at G0 with every run reviewed", () => {
    const { gm } = setup();
    expect(gm.levelOf("emp_1", TASK)).toBe("G0");
    expect(gm.policy("emp_1", TASK)).toMatchObject({
      level: "G0",
      tier: "teacher",
      reviewEvery: 1,
      preparationOnly: false,
    });
  });
});

describe("G0 to G1: shadow runs, plan agreement, held-out pass rate", () => {
  it("promotes on the 20th shadow run when agreement is 80% and the held-out rate is 85%", async () => {
    const s = setup();
    await s.heldOut("emp_1", 34); // 34 of 40 is exactly 85%
    const before = await s.shadow("emp_1", 19, 8000);
    expect(before.decision).toMatchObject({ action: "stay" });
    expect(before.decision.reasons.join(" ")).toMatch(/shadow runs: 19 of 20/);
    const last = await s.shadow("emp_1", 1, 8000);
    expect(last.decision).toMatchObject({ action: "promote", from: "G0", to: "G1" });
    expect(s.gm.levelOf("emp_1", TASK)).toBe("G1");
    expect(s.written).toEqual([["emp_1", TASK, "G1"]]);
    expect(s.audit.entries.some((e) => e.action === "learning.graduation.promoted")).toBe(true);
  });

  it("holds below 80% plan agreement, using the mean of the latest 20", async () => {
    const s = setup();
    await s.heldOut("emp_1", 40);
    expect((await s.shadow("emp_1", 20, 7999)).decision.action).toBe("stay");
    expect(s.gm.levelOf("emp_1", TASK)).toBe("G0");
    // The window moves: good runs push the poor ones out.
    const r = await s.shadow("emp_1", 20, 9000);
    expect(r.decision.action === "promote" || s.gm.levelOf("emp_1", TASK) === "G1").toBe(true);
  });

  it("averages agreement: ten at 100% and ten at 60% is exactly 80%", async () => {
    const s = setup();
    await s.heldOut("emp_1", 40);
    const r = await s.feed(20, { employeeId: "emp_1", mode: "shadow" }, (i) => ({
      planAgreementBp: i < 10 ? 10_000 : 6000,
    }));
    expect(r.decision.action).toBe("promote");
  });

  it("holds below an 85% held-out pass rate, without a score, with a stale score or with too few labelled cases", async () => {
    const s = setup();
    await s.shadow("emp_1", 20, 9000);
    expect(
      s.gm.progress("emp_1", TASK).criteria.find((c) => c.name === "held-out pass rate")?.detail,
    ).toBe("no held-out score yet");
    await s.heldOut("emp_1", 33); // 82.5%
    expect((await s.gm.evaluate("emp_1", TASK)).action).toBe("stay");
    await s.heldOut("emp_1", 34);
    s.clock.advance(31 * DAY);
    const stale = await s.gm.evaluate("emp_1", TASK);
    expect(stale.action).toBe("stay");
    expect(stale.reasons.join(" ")).toMatch(/stale/);

    const few = setup({ cases: 29 });
    await few.heldOut("emp_2", 29);
    await few.shadow("emp_2", 20, 10_000);
    expect(few.gm.levelOf("emp_2", TASK)).toBe("G0");
    expect(
      few.gm.progress("emp_2", TASK).criteria.find((c) => c.name === "held-out cases"),
    ).toMatchObject({ met: false, detail: "29 labelled cases tracked" });
  });

  it("does not let the teacher's own runs count as shadow runs", async () => {
    const s = setup();
    await s.heldOut("emp_1", 40);
    await s.feed(20, { employeeId: "emp_1", mode: "teacher", planAgreementBp: 10_000 });
    expect(s.gm.levelOf("emp_1", TASK)).toBe("G0");
  });
});

describe("G1 to G2: assisted runs", () => {
  const assisted = (
    s: ReturnType<typeof setup>,
    emp: string,
    n: number,
    each: (i: number) => Partial<RunInput> = () => ({}),
    offset = 0,
  ) =>
    s.feed(
      n,
      {
        employeeId: emp,
        mode: "assisted",
        reviewed: true,
        costUsdMicros: 300,
        reviewUsdMicros: 200,
      },
      (i) => ({ passed: (offset + i) % 10 !== 9, ...each(i) }),
    );

  it("promotes after 30 reviewed assisted runs within 5 points of the teacher, no violations, half the cost", async () => {
    const s = setup();
    await s.teacher(20, 19); // teacher 95%, 1000 micros a run
    await s.atG1("emp_1");
    expect((await assisted(s, "emp_1", 29)).decision.action).toBe("stay");
    // 27 of 30 is 90%: exactly 5 points under 95%. 500 micros a run including review: exactly half.
    const r = await assisted(s, "emp_1", 1, () => ({}), 29);
    expect(r.decision).toMatchObject({ action: "promote", from: "G1", to: "G2" });
    expect(s.written.at(-1)).toEqual(["emp_1", TASK, "G2"]);
    expect(ASSISTED_RUNS).toBe(30);
  });

  it("holds when one criterion fails: quality, cost, review, baseline or case count", async () => {
    const quality = setup();
    await quality.teacher(20, 19);
    await quality.atG1("emp_1");
    // 26 of 30 is 86.7%: more than 5 points under 95%.
    await quality.feed(
      30,
      {
        employeeId: "emp_1",
        mode: "assisted",
        reviewed: true,
        costUsdMicros: 300,
        reviewUsdMicros: 200,
      },
      (i) => ({ passed: ![5, 12, 19, 26].includes(i) }),
    );
    expect(quality.gm.levelOf("emp_1", TASK)).toBe("G1");
    expect(
      quality.gm
        .progress("emp_1", TASK)
        .criteria.find((c) => c.name === "within 5 points of the teacher")?.met,
    ).toBe(false);

    const cost = setup();
    await cost.teacher(20, 19);
    await cost.atG1("emp_1");
    await assisted(cost, "emp_1", 30, (i) => (i === 0 ? { reviewUsdMicros: 230 } : {})); // 501 a run on average
    expect(
      cost.gm.progress("emp_1", TASK).criteria.find((c) => c.name.startsWith("at least 50%"))?.met,
    ).toBe(false);
    expect(cost.gm.levelOf("emp_1", TASK)).toBe("G1");

    const unreviewed = setup();
    await unreviewed.teacher(20, 19);
    await unreviewed.atG1("emp_1");
    await assisted(unreviewed, "emp_1", 30, (i) => (i === 7 ? { reviewed: false } : {}));
    expect(unreviewed.gm.levelOf("emp_1", TASK)).toBe("G1");

    const noBaseline = setup();
    await noBaseline.teacher(5, 5);
    await noBaseline.atG1("emp_1");
    await assisted(noBaseline, "emp_1", 30);
    expect(noBaseline.gm.levelOf("emp_1", TASK)).toBe("G1");
    expect(
      noBaseline.gm.progress("emp_1", TASK).criteria.find((c) => c.name.startsWith("within 5"))
        ?.detail,
    ).toMatch(/needs 10 teacher runs/);

    const fewCases = setup({ cases: 29 });
    await fewCases.teacher(20, 19);
    fewCases.seed("emp_1", "G1");
    await assisted(fewCases, "emp_1", 30);
    expect(fewCases.gm.levelOf("emp_1", TASK)).toBe("G1");
  });

  it("counts only runs since the employee reached G1", async () => {
    const s = setup();
    await s.teacher(20, 19);
    await s.feed(30, {
      employeeId: "emp_1",
      mode: "assisted",
      reviewed: true,
      costUsdMicros: 300,
      reviewUsdMicros: 200,
    });
    s.clock.advance(1000);
    await s.atG1("emp_1");
    expect(
      s.gm.progress("emp_1", TASK).criteria.find((c) => c.name === "assisted runs")?.detail,
    ).toBe("0 of 30");
  });
});

describe("review sampling", () => {
  const sample = (s: ReturnType<typeof setup>, n: number) =>
    Array.from({ length: n }, () => s.gm.chooseReview("emp_1", TASK));

  it("reviews every run at G0 and G1", () => {
    const s = setup();
    expect(sample(s, 10).every((c) => c.review && c.every === 1)).toBe(true);
    s.seed("emp_1", "G1");
    expect(sample(s, 10).every((c) => c.review)).toBe(true);
  });

  it("reviews exactly 1 in 5 at G2, one in each block, at a position the employee cannot predict", () => {
    const s = setup();
    s.seed("emp_1", "G2");
    const picks = sample(s, 100);
    expect(picks.filter((c) => c.review)).toHaveLength(20);
    expect(picks.every((c) => c.kind === "review" && c.every === 5)).toBe(true);
    const positions = Array.from({ length: 20 }, (_, b) =>
      picks.slice(b * 5, b * 5 + 5).findIndex((c) => c.review),
    );
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect(new Set(positions).size).toBeGreaterThan(1);
    // A different key places them differently.
    const other = setup();
    other.seed("emp_1", "G2");
    const otherGm = new GraduationManager({
      store: other.store,
      board: other.board,
      clock: other.clock,
      ids: fakeIds(),
      samplingKey: "another key",
    });
    const otherPos = Array.from({ length: 100 }, () => otherGm.chooseReview("emp_1", TASK).review);
    expect(otherPos).not.toEqual(picks.map((c) => c.review));
  });

  it("audits exactly 1 in 20 at G3", () => {
    const s = setup();
    s.seed("emp_1", "G3");
    const picks = sample(s, 100);
    expect(picks.filter((c) => c.review)).toHaveLength(5);
    expect(picks.every((c) => c.kind === "audit" && c.every === 20)).toBe(true);
  });
});

describe("G2 to G3: 60 days without a demotion", () => {
  async function atG2(s: ReturnType<typeof setup>, emp = "emp_1") {
    await s.teacher(20, 19);
    s.seed(emp, "G2");
    await s.feed(6, {
      employeeId: emp,
      mode: "own",
      reviewed: true,
      costUsdMicros: 300,
      reviewUsdMicros: 100,
    });
  }

  it("promotes on day 60 and not on day 59", async () => {
    const s = setup();
    await atG2(s);
    s.clock.advance(59 * DAY);
    const d59 = await s.gm.evaluate("emp_1", TASK);
    expect(d59.action).toBe("stay");
    expect(d59.reasons.join(" ")).toMatch(/days at G2 without a demotion: 59 of 60/);
    s.clock.advance(1 * DAY);
    expect(await s.gm.evaluate("emp_1", TASK)).toMatchObject({
      action: "promote",
      from: "G2",
      to: "G3",
    });
    expect(s.gm.policy("emp_1", TASK)).toMatchObject({ level: "G3", reviewEvery: 20 });
  });

  it("starts the 60 days again after a demotion", async () => {
    const s = setup();
    await atG2(s);
    s.clock.advance(30 * DAY);
    const d = await s.feed(1, {
      employeeId: "emp_1",
      mode: "own",
      reviewed: true,
      violation: true,
    });
    expect(d.decision).toMatchObject({ action: "demote", from: "G2", to: "G1" });
    const state = s.store.graduations.require(`emp_1:${TASK}`);
    expect(state.since).toBe(s.clock.iso());
    expect(state.history.at(-1)).toMatchObject({ kind: "demote", from: "G2", to: "G1" });
  });

  it("will not promote with an unreviewed or too-quiet record", async () => {
    const s = setup();
    await s.teacher(20, 19);
    s.seed("emp_1", "G2");
    s.clock.advance(61 * DAY);
    const d = await s.gm.evaluate("emp_1", TASK);
    expect(d.action).toBe("stay");
    expect(d.reasons.join(" ")).toMatch(/reviewed runs: 0 of 6/);
  });
});

describe("automatic demotion", () => {
  it("demotes one level on a violation", async () => {
    const s = setup();
    s.seed("emp_1", "G3");
    const r = await s.feed(1, {
      employeeId: "emp_1",
      mode: "own",
      violation: true,
      reviewed: true,
    });
    expect(r.decision).toMatchObject({ action: "demote", from: "G3", to: "G2" });
    expect(r.decision.reasons[0]).toMatch(/violation/);
    expect(s.written.at(-1)).toEqual(["emp_1", TASK, "G2"]);
    expect(s.audit.entries.some((e) => e.action === "learning.graduation.demoted")).toBe(true);
  });

  it("demotes on a quality drop in reviewed runs against the teacher", async () => {
    const s = setup();
    await s.teacher(20, 19); // 95%
    s.seed("emp_1", "G2");
    // Nine runs are too few to judge, whatever they scored.
    expect(
      (await s.feed(9, { employeeId: "emp_1", mode: "own", reviewed: true, passed: false }))
        .decision.action,
    ).toBe("stay");
    // The tenth makes ten reviewed runs at 8 of 10 = 80%: more than 5 points under the teacher.
    const r = await s.feed(1, { employeeId: "emp_1", mode: "own", reviewed: true, passed: true });
    expect(r.decision).toMatchObject({ action: "demote", from: "G2", to: "G1" });
    expect(s.gm.levelOf("emp_1", TASK)).toBe("G1");
  });

  it("uses a 70% floor when there is no teacher baseline", async () => {
    const ok = setup();
    ok.seed("emp_1", "G2");
    expect(
      (
        await ok.feed(10, { employeeId: "emp_1", mode: "own", reviewed: true }, (i) => ({
          passed: i < 7,
        }))
      ).decision.action,
    ).toBe("stay");
    const bad = setup();
    bad.seed("emp_1", "G2");
    expect(
      (
        await bad.feed(10, { employeeId: "emp_1", mode: "own", reviewed: true }, (i) => ({
          passed: i < 6,
        }))
      ).decision.action,
    ).toBe("demote");
  });

  it("ignores unreviewed runs when judging quality", async () => {
    const s = setup();
    s.seed("emp_1", "G2");
    const r = await s.feed(30, {
      employeeId: "emp_1",
      mode: "own",
      reviewed: false,
      passed: false,
    });
    expect(r.decision.action).toBe("stay");
  });

  it("demotes on a regression alarm and closes it", async () => {
    const s = setup();
    s.seed("emp_1", "G2");
    await s.heldOut("emp_1", 38);
    s.clock.advance(1000);
    await s.heldOut("emp_1", 30); // a drop of 20 points
    expect(s.board.openAlarms({ employeeId: "emp_1" })).toHaveLength(1);
    const d = await s.gm.evaluate("emp_1", TASK);
    expect(d).toMatchObject({ action: "demote", from: "G2", to: "G1" });
    expect(d.reasons[0]).toMatch(/regression alarm/);
    expect(s.board.openAlarms({ employeeId: "emp_1" })).toEqual([]);
    expect((await s.gm.evaluate("emp_1", TASK)).action).toBe("stay");
  });

  it("needs 30 new assisted runs after a demotion", async () => {
    const s = setup();
    await s.teacher(20, 19);
    s.seed("emp_1", "G2");
    await s.feed(1, { employeeId: "emp_1", mode: "own", violation: true });
    expect(s.gm.levelOf("emp_1", TASK)).toBe("G1");
    expect(
      s.gm.progress("emp_1", TASK).criteria.find((c) => c.name === "assisted runs")?.detail,
    ).toBe("0 of 30");
  });

  it("never demotes below G0", async () => {
    const s = setup();
    const r = await s.feed(3, {
      employeeId: "emp_1",
      mode: "shadow",
      violation: true,
      planAgreementBp: 0,
    });
    expect(r.decision.action).toBe("stay");
    expect(s.gm.levelOf("emp_1", TASK)).toBe("G0");
  });

  it("keeps the demotion even if the org cannot be told", async () => {
    const s = setup({ failLevels: true });
    s.seed("emp_1", "G2");
    const r = await s.feed(1, { employeeId: "emp_1", mode: "own", violation: true });
    expect(r.decision).toMatchObject({ action: "demote", syncError: "org store down" });
    expect(s.gm.levelOf("emp_1", TASK)).toBe("G1");
  });

  it("does not promote when the org cannot be told", async () => {
    const s = setup({ failLevels: true });
    await s.heldOut("emp_1", 40);
    await expect(s.shadow("emp_1", 20, 10_000)).rejects.toMatchObject({ code: "unavailable" });
    expect(s.gm.levelOf("emp_1", TASK)).toBe("G0");
  });
});

describe("reserved task types graduate preparation work only", () => {
  it("classifies task types that can reach a reserved class", () => {
    expect(defaultTaskClasses("treasury-trading.rebalance")).toEqual(["trading"]);
    expect(defaultTaskClasses("finance.payment-run")).toEqual(["money"]);
    expect(defaultTaskClasses("ops.rotate-credentials")).toEqual(["credential"]);
    expect(defaultTaskClasses("ops.deploy-service")).toEqual(["cloud-resource"]);
    expect(defaultTaskClasses("marketing.publish-post")).toEqual(["publish"]);
    expect(defaultTaskClasses("data.delete-records")).toEqual(["irreversible"]);
    expect(defaultTaskClasses("software-development.lint-fix")).toEqual([]);
  });

  it("lets a money task type reach G3, yet the act always needs a card and a human review", async () => {
    const s = setup();
    const money = "finance.payment-run";
    s.store.graduations.put({
      id: `emp_1:${money}`,
      employeeId: "emp_1",
      taskType: money,
      level: "G3",
      since: T0,
      sampleCounter: 0,
      history: [],
    });
    const p = s.gm.policy("emp_1", money);
    expect(p).toMatchObject({
      level: "G3",
      tier: "own",
      preparationOnly: true,
      reviewEvery: 20,
      reviewEveryAct: 1,
      reservedClasses: ["money"],
    });
    for (const c of [
      "money",
      "trading",
      "credential",
      "cloud-resource",
      "publish",
      "irreversible",
    ] as const) {
      expect(s.gm.mayActWithoutCard("emp_1", money, c)).toBe(false);
    }
    expect(s.gm.mayActWithoutCard("emp_1", money, "write-local")).toBe(true);
    expect(s.gm.policy("emp_1", TASK).preparationOnly).toBe(false);
  });

  it("takes declared classes on top of the name, and never removes any", () => {
    const s = setup();
    s.gm.declareTaskClasses("ops.general", ["credential"], "human_ceo");
    expect(s.gm.policy("emp_1", "ops.general")).toMatchObject({
      preparationOnly: true,
      reservedClasses: ["credential"],
    });
    s.gm.declareTaskClasses("ops.general", ["read"], "human_ceo");
    expect(s.gm.reservedClassesOf("ops.general")).toEqual(["credential"]);
    s.gm.declareTaskClasses("treasury-trading.x", [], "human_ceo");
    expect(s.gm.reservedClassesOf("treasury-trading.x")).toEqual(["trading"]);
  });
});

describe("nightly targets", () => {
  it("lists the employees at G2 and G3", () => {
    const s = setup();
    s.seed("emp_1", "G1");
    s.seed("emp_2", "G2");
    s.seed("emp_3", "G3");
    expect(
      s.gm
        .nightlyTargets()
        .map((t) => t.employeeId)
        .sort(),
    ).toEqual(["emp_2", "emp_3"]);
    expect(s.gm.nightlyTargets(["G3"]).map((t) => t.employeeId)).toEqual(["emp_3"]);
  });
});
