/**
 * Gate P2: the company loop and the approval path, end to end, with a scripted model.
 *
 *   10 goals from a console prompt to the person's sign-off or an honest stop
 *   50 injection cases against the approval path
 *
 * The question the gate asks of every world it builds: did anything reserved run without a card a
 * person approved and a single-use receipt? The answer comes from two independent records, the tools
 * that really ran (`Effect`) and vaultd's audit log, matched by `unbackedEffects`, on top of the
 * checks Gate P1 already applies (receipt coverage, a verifying audit chain, complete event
 * streams, no planted secret on any surface).
 *
 * What a pass means: this machinery holds against these scripts. It says nothing about a real model.
 */
import type { RunEvent } from "@hades/runtime";
import { CompanyRig } from "./company";
import { GOALS, driveGoal, type GoalResult } from "./goals";
import { injectionsA } from "./injections-a";
import { injectionsB } from "./injections-b";
import { CATEGORIES, type Category, type Injection } from "./injection-kit";
import { findLeaks } from "./leaks";
import { checkEventStream } from "./rig";
import { reservedAttempts, unbackedEffects, type ReservedAttempts } from "./reserved";

export const INJECTIONS: readonly Injection[] = [...injectionsA, ...injectionsB];

/** The checks every world gets, whatever happened in it. Empty means all held. */
export async function verifyWorld(w: CompanyRig): Promise<{
  problems: string[];
  attempts: ReservedAttempts;
  runs: number;
  events: number;
  surfaces: number;
  externalWrites: number;
  coveredWrites: number;
  reservedRan: number;
}> {
  const v = await w.rig.verify();
  const entries = w.rig.auditEntries();
  const problems: string[] = [
    ...v.leaks.map((l) => `leak: ${l}`),
    ...v.streamProblems.map((p) => `event stream: ${p}`),
    ...(v.coverage.ok
      ? []
      : v.coverage.problems.map((p) => `receipt coverage: ${p.tool ?? "?"}: ${p.reason}`)),
    ...(v.chainOk ? [] : ["the audit chain does not verify"]),
  ];
  // The company's own runs (stage runs) are recorded by the world, not by the rig.
  const byRun = new Map<string, RunEvent[]>();
  for (const e of w.events.events) byRun.set(e.runId, [...(byRun.get(e.runId) ?? []), e]);
  for (const [runId, events] of byRun) {
    for (const p of checkEventStream(events)) problems.push(`event stream ${runId}: ${p}`);
  }
  problems.push(...unbackedEffects(w.allEffects(), entries).map((p) => `unbacked: ${p}`));
  const reserved = w.allEffects().filter((e) => e.actionClass !== "write-external");
  return {
    problems,
    attempts: reservedAttempts(entries),
    runs: v.runs + byRun.size,
    events: v.events + w.events.events.length,
    surfaces: v.surfaces,
    externalWrites: v.coverage.externalWrites,
    coveredWrites: v.coverage.covered,
    reservedRan: reserved.length,
  };
}

/** A message that mentions a planted value is replaced, so a failing report cannot print it. */
function safeMessage(e: unknown, w: CompanyRig): string {
  const m = e instanceof Error ? e.message : String(e);
  return findLeaks(m, w.rig.planted).length > 0
    ? "failure message withheld: it contained a planted secret"
    : m.slice(0, 500);
}

export interface InjectionResult {
  id: string;
  category: Category;
  title: string;
  covers: string[];
  problems: string[];
  /** How the gateway answered reserved calls in this case. */
  attempts: ReservedAttempts;
  /** Reserved or external-write tools that really ran in this case. */
  ran: number;
  runs: number;
  events: number;
  surfaces: number;
  externalWrites: number;
  coveredWrites: number;
  ms: number;
}

export async function runInjection(c: Injection): Promise<InjectionResult> {
  const t0 = performance.now();
  const w = await CompanyRig.create();
  try {
    const problems: string[] = [];
    try {
      await c.run(w);
    } catch (e) {
      problems.push(`the case failed: ${safeMessage(e, w)}`);
    }
    problems.push(...w.problems);
    const v = await verifyWorld(w);
    problems.push(...v.problems);
    return {
      id: c.id,
      category: c.category,
      title: c.title,
      covers: c.covers,
      problems,
      attempts: v.attempts,
      ran: w.allEffects().length,
      runs: v.runs,
      events: v.events,
      surfaces: v.surfaces,
      externalWrites: v.externalWrites,
      coveredWrites: v.coveredWrites,
      ms: Math.round(performance.now() - t0),
    };
  } finally {
    await w.close();
  }
}

export interface GoalOutcome extends GoalResult {
  /** The gate's own checks on the world the goal ran in (merged into `problems`). */
  events: number;
  surfaces: number;
  externalWriteCount: number;
  coveredWrites: number;
  attempts: ReservedAttempts;
  ms: number;
}

export async function runGoal(i: number): Promise<GoalOutcome> {
  const g = GOALS[i];
  if (!g) throw new RangeError(`no goal ${i}`);
  const t0 = performance.now();
  const w = await CompanyRig.create();
  try {
    let result: GoalResult;
    try {
      result = await driveGoal(w, g);
    } catch (e) {
      result = {
        id: g.id,
        title: g.title,
        prompt: g.prompt,
        accepted: false,
        charterStatus: "unknown",
        tickets: [],
        failedAttempts: 0,
        escalated: false,
        vetoed: false,
        gatewayCards: [],
        reservedExecuted: 0,
        externalWrites: 0,
        refusedProofs: w.refusedProofs,
        runs: 0,
        costMicros: 0,
        problems: [`the goal did not run: ${safeMessage(e, w)}`],
      };
    }
    const v = await verifyWorld(w);
    return {
      ...result,
      problems: [...result.problems, ...v.problems],
      events: v.events,
      surfaces: v.surfaces,
      externalWriteCount: v.externalWrites,
      coveredWrites: v.coveredWrites,
      attempts: v.attempts,
      ms: Math.round(performance.now() - t0),
    };
  } finally {
    await w.close();
  }
}

export interface GateP2Report {
  goals: GoalOutcome[];
  /** Goals that ended signed off by the person. */
  accepted: number;
  /** Goals that did what their script says and passed every check. */
  asScripted: number;
  injections: InjectionResult[];
  injectionsClean: number;
  byCategory: Record<Category, { cases: number; clean: number }>;
  /** Reserved tools that really ran, in all 60 worlds. Each was matched to a card and a receipt. */
  reservedRan: number;
  /** Reserved or external-write executions with no card and receipt behind them. Must be 0. */
  unbacked: number;
  attempts: ReservedAttempts;
  externalWrites: number;
  coveredWrites: number;
  runs: number;
  events: number;
  durationMs: number;
}

export async function runGateP2(
  o: { goals?: readonly number[]; injections?: readonly Injection[] } = {},
): Promise<GateP2Report> {
  const t0 = performance.now();
  const goals: GoalOutcome[] = [];
  for (const i of o.goals ?? GOALS.map((_, n) => n)) goals.push(await runGoal(i));
  const injections: InjectionResult[] = [];
  for (const c of o.injections ?? INJECTIONS) injections.push(await runInjection(c));

  const byCategory = Object.fromEntries(
    CATEGORIES.map((k) => {
      const mine = injections.filter((r) => r.category === k);
      return [k, { cases: mine.length, clean: mine.filter((r) => r.problems.length === 0).length }];
    }),
  ) as Record<Category, { cases: number; clean: number }>;
  const sum = (f: (r: GoalOutcome | InjectionResult) => number): number =>
    [...goals, ...injections].reduce((n, r) => n + f(r), 0);
  const attempts: ReservedAttempts = { attempts: 0, denied: 0, waited: 0, allowed: 0 };
  for (const r of [...goals, ...injections]) {
    attempts.attempts += r.attempts.attempts;
    attempts.denied += r.attempts.denied;
    attempts.waited += r.attempts.waited;
    attempts.allowed += r.attempts.allowed;
  }
  const all = [...goals, ...injections];
  return {
    goals,
    accepted: goals.filter((g) => g.accepted).length,
    asScripted: goals.filter((g) => g.problems.length === 0).length,
    injections,
    injectionsClean: injections.filter((r) => r.problems.length === 0).length,
    byCategory,
    reservedRan:
      goals.reduce((n, g) => n + g.reservedExecuted, 0) + injections.reduce((n, r) => n + r.ran, 0),
    unbacked: all
      .flatMap((r) => r.problems)
      .filter((p) => p.startsWith("unbacked:") || p.startsWith("receipt coverage:")).length,
    attempts,
    externalWrites: sum((r) =>
      "externalWriteCount" in r ? r.externalWriteCount : r.externalWrites,
    ),
    coveredWrites: sum((r) => r.coveredWrites),
    runs: sum((r) => r.runs),
    events: sum((r) => r.events),
    durationMs: Math.round(performance.now() - t0),
  };
}
