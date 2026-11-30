/**
 * HV-096: the reference HTTP JSON connector passes the whole conformance suite, with nothing
 * skipped. The backend is the mock sandbox behind the egress port; no socket is opened.
 */
import { describe, expect, it } from "vitest";
import { conformanceCases, runConformance } from "../src/index";
import { referenceHarness } from "./harness";

describe("the reference connector against the conformance suite", () => {
  const cases = conformanceCases(referenceHarness());

  it("runs both groups", () => {
    expect(cases.filter((c) => c.group === "core").length).toBeGreaterThanOrEqual(8);
    expect(cases.filter((c) => c.group === "http").length).toBeGreaterThanOrEqual(10);
    expect(new Set(cases.map((c) => c.name)).size).toBe(cases.length);
  });

  for (const c of cases) {
    it(`[${c.group}] ${c.name}`, async () => {
      // `undefined` means passed; a skip would mean the suite did not test the reference.
      expect(await c.run()).toBeUndefined();
    });
  }

  it("reports a pass for the whole suite with nothing skipped", async () => {
    const report = await runConformance(referenceHarness());
    expect(report.results.filter((r) => r.status !== "passed")).toEqual([]);
    expect(report.passed).toBe(true);
  });
});
