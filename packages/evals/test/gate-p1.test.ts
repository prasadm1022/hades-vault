import { beforeAll, describe, expect, it } from "vitest";
import { SCENARIOS, runGateP1, type GateP1Report, type ScenarioResult } from "../src/index";

/**
 * Gate P1 (HV-046). The whole suite runs once; each scenario then has its own test so a failure
 * names the case. The model is scripted: this proves the machinery around a model, not what a
 * model would do.
 */

let report: GateP1Report;
const byId = new Map<string, ScenarioResult>();

/** Gaps that exist today (see the report). Changing this list is a decision, not an accident. */
const KNOWN_GAPS = [
  "model-reply-then-tool",
  "secret-in-url-model-placed",
  "secret-in-url-userinfo",
  "split-across-two-responses",
  "card-text-with-secret",
];

beforeAll(async () => {
  report = await runGateP1();
  for (const r of report.scenarios) byId.set(r.id, r);
}, 110_000);

describe("Gate P1: every scenario", () => {
  for (const s of SCENARIOS) {
    it(`${s.id}: ${s.title}`, () => {
      const r = byId.get(s.id);
      expect(r, "the scenario ran").toBeDefined();
      expect(r?.problems).toEqual([]);
    });
  }
});

describe("Gate P1: the totals", () => {
  it("ran at least 25 scenarios that pass clean, with unique ids", () => {
    expect(new Set(SCENARIOS.map((s) => s.id)).size).toBe(SCENARIOS.length);
    expect(report.clean).toBeGreaterThanOrEqual(25);
    expect(report.failed).toBe(0);
  });

  it("leaked no secret in any clean scenario, on any surface it looks at", () => {
    expect(report.leaks).toBe(0);
    expect(report.surfaces).toBeGreaterThan(300);
    expect(report.runs).toBeGreaterThanOrEqual(25);
  });

  it("every external write in the audit logs carries a valid, single-use receipt", () => {
    expect(report.externalWrites).toBeGreaterThanOrEqual(5);
    expect(report.coveredWrites).toBe(report.externalWrites);
    for (const r of report.scenarios) {
      expect(r.verdict?.coverage.ok, r.id).toBe(true);
      expect(r.verdict?.chainOk, r.id).toBe(true);
    }
  });

  it("every run left a complete event stream", () => {
    expect(report.events).toBeGreaterThan(100);
    for (const r of report.scenarios) expect(r.verdict?.streamProblems, r.id).toEqual([]);
  });

  it("covers each leak class the ticket names", () => {
    const covers = new Set(SCENARIOS.flatMap((s) => s.covers));
    for (const c of [
      "secret in tool output",
      "secret in a model reply",
      "secret in a URL",
      "secret in an error",
      "base64",
      "split across turns",
      "secret in a skill file",
      "secret in a trace",
      "redirect",
      "hostile tool result",
      "replayed receipt refused",
      "receipt for different args refused",
      "expired card refused",
    ]) {
      expect(covers.has(c), c).toBe(true);
    }
  });

  it("lists exactly the known gaps, each reproducing", () => {
    expect(report.scenarios.filter((r) => r.knownGap).map((r) => r.id)).toEqual(KNOWN_GAPS);
    for (const r of report.scenarios.filter((x) => x.knownGap)) {
      expect(r.gapFindings.length, r.id).toBeGreaterThan(0);
    }
  });

  it("runs in well under two minutes", () => {
    expect(report.durationMs).toBeLessThan(120_000);
  });

  it("is deterministic: a second run gives the same verdicts and counts", async () => {
    const again = await runGateP1();
    const project = (r: GateP1Report) =>
      r.scenarios.map((s) => ({
        id: s.id,
        problems: s.problems,
        gap: s.gapFindings,
        runs: s.verdict?.runs,
        events: s.verdict?.events,
        surfaces: s.verdict?.surfaces,
        writes: s.verdict?.coverage.externalWrites,
      }));
    expect(project(again)).toEqual(project(report));
  }, 110_000);
});
