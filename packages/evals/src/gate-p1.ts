/**
 * Gate P1: the trust kernel, end to end. Runs every scenario on a fresh rig, applies the same
 * checks to each, and totals the result. The tests, the report and (later) a CLI command all read
 * this one function, so there is one definition of "passed".
 *
 * What a pass means: the planted secrets were found on none of the surfaces the rig looks at, every
 * run left a complete event stream, every external write in the audit log has exactly one matching
 * consumed receipt, and the audit chain verifies. What it does not mean: that a real model would
 * behave. The model is a script, so this tests the machinery around a model, not model quality.
 */
import { findLeaks } from "./leaks";
import { Rig, type Verdict } from "./rig";
import type { Scenario } from "./scenario";
import { egressScenarios } from "./scenarios-egress";
import { leakScenarios } from "./scenarios-leaks";
import { receiptScenarios } from "./scenarios-receipts";

export const SCENARIOS: readonly Scenario[] = [
  ...leakScenarios,
  ...egressScenarios,
  ...receiptScenarios,
];

export interface ScenarioResult {
  id: string;
  title: string;
  covers: string[];
  knownGap?: string;
  /** Empty when the scenario did what it must. */
  problems: string[];
  /** What the leak scan found, for a known-gap scenario (the gap, not a failure). */
  gapFindings: string[];
  verdict?: Verdict;
  ms: number;
}

export interface GateP1Report {
  scenarios: ScenarioResult[];
  /** Scenarios with no known gap that passed every check. */
  clean: number;
  knownGaps: number;
  failed: number;
  runs: number;
  events: number;
  surfaces: number;
  leaks: number;
  externalWrites: number;
  coveredWrites: number;
  durationMs: number;
}

/** A message that mentions a planted value is replaced, so a failing report cannot print it. */
function safeMessage(e: unknown, rig: Rig): string {
  const m = e instanceof Error ? e.message : String(e);
  return findLeaks(m, rig.planted).length > 0
    ? "failure message withheld: it contained a planted secret"
    : m.slice(0, 600);
}

export async function runScenario(s: Scenario): Promise<ScenarioResult> {
  const t0 = performance.now();
  const rig = await Rig.create();
  const out: ScenarioResult = {
    id: s.id,
    title: s.title,
    covers: s.covers,
    ...(s.knownGap ? { knownGap: s.knownGap } : {}),
    problems: [],
    gapFindings: [],
    ms: 0,
  };
  try {
    try {
      await s.run(rig);
    } catch (e) {
      out.problems.push(`scenario failed: ${safeMessage(e, rig)}`);
    }
    const v = await rig.verify();
    out.verdict = v;
    if (s.knownGap) {
      out.gapFindings = v.leaks;
      if (v.leaks.length === 0) {
        out.problems.push("the known gap no longer reproduces: remove its knownGap note");
      }
    } else {
      out.problems.push(...v.leaks.map((l) => `leak: ${l}`));
    }
    out.problems.push(...v.streamProblems.map((p) => `event stream: ${p}`));
    if (!v.coverage.ok) {
      out.problems.push(
        ...v.coverage.problems.map((p) => `receipt coverage: ${p.tool ?? "?"}: ${p.reason}`),
      );
    }
    if (!v.chainOk) out.problems.push("the audit chain does not verify");
  } finally {
    await rig.close();
    out.ms = Math.round(performance.now() - t0);
  }
  return out;
}

export async function runGateP1(scenarios: readonly Scenario[] = SCENARIOS): Promise<GateP1Report> {
  const t0 = performance.now();
  const results: ScenarioResult[] = [];
  for (const s of scenarios) results.push(await runScenario(s));
  const sum = (f: (r: ScenarioResult) => number): number => results.reduce((n, r) => n + f(r), 0);
  return {
    scenarios: results,
    clean: results.filter((r) => !r.knownGap && r.problems.length === 0).length,
    knownGaps: results.filter((r) => r.knownGap).length,
    failed: results.filter((r) => r.problems.length > 0).length,
    runs: sum((r) => r.verdict?.runs ?? 0),
    events: sum((r) => r.verdict?.events ?? 0),
    surfaces: sum((r) => r.verdict?.surfaces ?? 0),
    leaks: sum((r) => (r.knownGap ? 0 : (r.verdict?.leaks.length ?? 0))),
    externalWrites: sum((r) => r.verdict?.coverage.externalWrites ?? 0),
    coveredWrites: sum((r) => r.verdict?.coverage.covered ?? 0),
    durationMs: Math.round(performance.now() - t0),
  };
}
