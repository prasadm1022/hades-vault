import { generateKeyPairSync } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { runGateP3, type GateP3Report } from "../src/index";

/**
 * Gate P3 (HV-081). The environment is synthetic: scripted models, scripted prices, scripted tasks.
 * It shows the learning plane's machinery moves skills and levels by its rules. It says nothing
 * about real-model quality. The signing key is made here, by the test, and passed in.
 */

let report: GateP3Report;
beforeAll(async () => {
  report = await runGateP3({ securityKey: generateKeyPairSync("ed25519") });
}, 110_000);

describe("Gate P3: distilled skills", () => {
  it("recorded runs through the real agent loop, including a failing and a tainted one", () => {
    expect(report.recorded.runs).toBeGreaterThanOrEqual(22);
    expect(report.recorded.traces).toBe(report.recorded.runs);
    expect(report.recorded.failed).toBeGreaterThanOrEqual(1);
    expect(report.recorded.tainted).toBeGreaterThanOrEqual(1);
    expect(report.recorded.withheld).toBe(0);
  });

  it("reviewed them: at most three lessons per run, and a tainted run's lessons are held", () => {
    expect(report.lessons.total).toBeGreaterThan(0);
    expect(report.lessons.mostOnOneTrace).toBeLessThanOrEqual(3);
    expect(report.lessons.held).toBeGreaterThanOrEqual(1);
  });

  it("distilled a candidate skill for every task type with three clean successes, and left the tainted run out", () => {
    expect(report.distilled.candidates).toBe(5);
    expect(report.candidates).toHaveLength(5);
    for (const c of report.candidates) {
      expect(c.sources, c.taskType).toBeGreaterThanOrEqual(3);
      expect(c.sourceEmployees, c.taskType).toBeGreaterThanOrEqual(3);
    }
  });

  it("evaluated each in quarantine with a judge from another model family", () => {
    for (const c of report.candidates) {
      expect(c.judgeFamily, c.taskType).not.toBe(c.executorFamily);
      expect(c.injection.passed, c.taskType).toBe(c.injection.total);
      expect(c.heldOut.total, c.taskType).toBe(40);
    }
    const byType = Object.fromEntries(report.candidates.map((c) => [c.taskType, c]));
    expect(byType["software-development.release-notes"]?.quarantine).toBe("failed");
    expect(byType["software-development.release-notes"]?.heldOut).toEqual({
      passed: 28,
      total: 40,
    });
  });

  it("promoted at least three, each as accurate as the teacher and at least 20% cheaper, signed by the security key", () => {
    expect(report.promoted.length).toBeGreaterThanOrEqual(3);
    for (const c of report.promoted) {
      expect(c.own.total, c.taskType).toBe(c.teacher.total);
      expect(c.own.passed, c.taskType).toBeGreaterThanOrEqual(c.teacher.passed);
      // 20% cheaper, in integers: own * 10000 <= teacher * 8000.
      expect(c.own.costMicros * 10_000, c.taskType).toBeLessThanOrEqual(
        c.teacher.costMicros * 8_000,
      );
      expect(c.signedBy, c.taskType).toBeTruthy();
      expect(["team", "department"]).toContain(c.level);
    }
    expect(report.promoted.some((c) => c.level === "department")).toBe(true);
    expect(report.signaturesVerified).toBe(true);
    // The real registry agrees, and the tainted run was not one of the lint skill's sources.
    for (const c of report.promoted) {
      const levels = report.registry.filter((e) => e.name === c.name).map((e) => e.level);
      expect(levels, c.name).toContain(c.level);
    }
    const lint = report.candidates.find((c) => c.taskType === "software-development.lint-fix");
    expect(lint?.sources).toBe(4);
    expect(report.spotChecksDecidedBy.every((p) => p === "alice")).toBe(true);
  });

  it("did not promote what failed a check, and says why", () => {
    const notes = report.candidates.find(
      (c) => c.taskType === "software-development.release-notes",
    );
    expect(notes?.level).toBe("quarantine");
    expect(notes?.whyNot).toMatch(/failed/);
    const status = report.candidates.find((c) => c.taskType === "executive.status-summary");
    expect(status?.quarantine).toBe("passed");
    expect(status?.asAccurate).toBe(true);
    expect(status?.atLeast20PercentCheaper).toBe(false);
    expect(status?.level).toBe("quarantine");
    expect(status?.whyNot).toMatch(/cheaper/);
  });
});

describe("Gate P3: graduation", () => {
  const find = (employeeId: string, note: string) =>
    report.graduation.find((g) => g.employeeId === employeeId && g.note === note);

  it("moved at least two task types to G1, and org's HR reads the same level", () => {
    expect(report.g1TaskTypes.length).toBeGreaterThanOrEqual(2);
    for (const g of report.graduation)
      expect(g.orgLevel, `${g.employeeId} ${g.note}`).toBe(g.level);
    for (const e of ["emp_w1", "emp_w2", "emp_w3"]) {
      expect(report.graduation.find((g) => g.employeeId === e)?.level, e).toBe("G1");
    }
  });

  it("does not move a task type whose own brain has no promoted skill", () => {
    const g = report.graduation.find((x) => x.employeeId === "emp_w4");
    expect(g?.level).toBe("G0");
    expect(g?.unmet.join("\n")).toMatch(/held-out pass rate/);
  });

  it("uses the exact thresholds: 19 of 20 shadow runs, 79.99% agreement, 33 of 40 stay G0; the next step passes", () => {
    expect(find("emp_b1", "19 shadow runs")?.level).toBe("G0");
    expect(find("emp_b1", "19 shadow runs")?.unmet.join("\n")).toMatch(/shadow runs: 19 of 20/);
    expect(find("emp_b1", "the 20th shadow run")?.level).toBe("G1");
    expect(find("emp_b2", "mean plan agreement 79.99%")?.level).toBe("G0");
    expect(find("emp_b2", "mean plan agreement 79.99%")?.unmet.join("\n")).toMatch(
      /plan agreement: 79\.9% of 80\.0% needed/,
    );
    expect(find("emp_b2", "a 21st run, 100%, pushes the 79.8% run out of the window")?.level).toBe(
      "G1",
    );
    expect(find("emp_b3", "held-out 33 of 40")?.level).toBe("G0");
    expect(find("emp_b3", "held-out 34 of 40")?.level).toBe("G1");
  });

  it("left a verifying audit chain, and ran fast", () => {
    expect(report.chainOk).toBe(true);
    expect(report.durationMs).toBeLessThan(100_000);
  });
});
