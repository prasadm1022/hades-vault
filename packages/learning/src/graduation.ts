import {
  isReserved,
  sha256Hex,
  type ActionClass,
  type AuditPort,
  type ClockPort,
  type GraduationLevel,
  type IdPort,
  type ModelTier,
} from "@hades/schemas";
import { fail } from "./errors";
import { employeeSubject, type EvalBoard } from "./evalboard";
import { GraduationRun, GraduationState, TaskProfile, type RunMode } from "./records";
import type { LearningStore } from "./store";
import { DAY_MS, bpOf, formatBp, uniq } from "./util";

/*
 * HV-076: who executes, per employee and task type.
 *
 *   G0  the teacher executes; the employee plans in shadow.
 *   G1  the employee executes and every run is reviewed.      needs 20 shadow runs, plan agreement and a held-out pass rate
 *   G2  one run in five is reviewed.                          needs 30 assisted runs, close to the teacher, no violations, much cheaper
 *   G3  one run in twenty is audited, nightly regression.     needs 60 days at G2 without a demotion
 *
 * Graduation moves the brain, never the hands: nothing here touches a grant. Task types that can
 * reach a reserved class (money, trading, credentials, cloud, publishing, irreversible acts) graduate
 * their preparation work only: the act itself always needs a human-approved card, whatever the level.
 * A drop in quality, a violation or a regression alarm demotes automatically.
 */

export const SHADOW_RUNS = 20;
export const PLAN_AGREEMENT_BP = 8000;
export const HELD_OUT_PASS_BP = 8500;
export const ASSISTED_RUNS = 30;
/** The employee may be this many points below the teacher's pass rate. */
export const QUALITY_GAP_BP = 500;
/** The employee must cost at most (10000 - this) of the teacher per run, review spend included. */
export const COST_SAVING_BP = 5000;
export const G3_DAYS = 60;
/** One run in this many is reviewed (G2) or audited (G3). G0 and G1 review every run. */
export const REVIEW_EVERY: Record<GraduationLevel, number> = { G0: 1, G1: 1, G2: 5, G3: 20 };

/**
 * Demotion waits for a drop twice as big as the gap that is allowed for promotion, so an employee
 * who just made it over the bar is not demoted by the next run of bad luck.
 */
export const DEMOTION_GAP_BP = 1000;

const MIN_TEACHER_RUNS = 10;
const TEACHER_WINDOW = 100;
const MIN_DEMOTION_WINDOW = 10;
const DEMOTION_WINDOW = 20;
const ABSOLUTE_FLOOR_BP = 7000;
const MIN_G2_REVIEWED = 6;
const MAX_SCORE_AGE_DAYS = 30;

const ORDER: readonly GraduationLevel[] = ["G0", "G1", "G2", "G3"];
const up = (l: GraduationLevel): GraduationLevel | undefined => ORDER[ORDER.indexOf(l) + 1];
const down = (l: GraduationLevel): GraduationLevel | undefined => ORDER[ORDER.indexOf(l) - 1];

/** G0 is the teacher; from G1 the employee's own brain executes. */
export const tierFor = (level: GraduationLevel): ModelTier => (level === "G0" ? "teacher" : "own");

const HINTS: readonly [RegExp, ActionClass][] = [
  [/^treasury-trading\./, "trading"],
  [/(^|[.-])trad(?:e|es|ing)([.-]|$)/, "trading"],
  [
    /(^|[.-])(?:payment|payments|payout|payouts|transfer|transfers|refund|refunds|wire|spend|purchase|billing)([.-]|$)/,
    "money",
  ],
  [
    /(^|[.-])(?:credential|credentials|secret|secrets|token|tokens|password|passwords|keys?)([.-]|$)/,
    "credential",
  ],
  [/(^|[.-])(?:deploy|provision|terraform|infra)([.-]|$)/, "cloud-resource"],
  [/(^|[.-])(?:publish|release|announce|broadcast)([.-]|$)/, "publish"],
  [/(^|[.-])(?:delete|drop|wipe|destroy|terminate|purge|irreversible)([.-]|$)/, "irreversible"],
];

/** A guess from the task type's name. A declared profile (below) adds to it and nothing removes from it. */
export function defaultTaskClasses(taskType: string): ActionClass[] {
  return uniq(HINTS.filter(([re]) => re.test(taskType)).map(([, c]) => c));
}

/** Where the level is kept for the org (its `levels` collection). The learning plane writes it; org never promotes. */
export interface LevelPort {
  set(
    employeeId: string,
    taskType: string,
    level: GraduationLevel,
    reason: string,
  ): Promise<void> | void;
}

export interface GraduationDeps {
  store: LearningStore;
  board: EvalBoard;
  clock: ClockPort;
  ids: IdPort;
  audit?: AuditPort;
  levels?: LevelPort;
  /** Secret that places the reviewed run inside each block of five or twenty. From the vault; the default is a fixed label. */
  samplingKey?: string;
}

export interface RunInput {
  employeeId: string;
  taskType: string;
  mode: RunMode;
  passed: boolean;
  planAgreementBp?: number;
  violation?: boolean;
  reviewed?: boolean;
  costUsdMicros: number;
  reviewUsdMicros?: number;
  runId?: string;
}

export interface Criterion {
  name: string;
  met: boolean;
  detail: string;
}

export interface Progress {
  level: GraduationLevel;
  next?: GraduationLevel;
  criteria: Criterion[];
  ready: boolean;
}

export interface Decision {
  action: "stay" | "promote" | "demote";
  from: GraduationLevel;
  to: GraduationLevel;
  reasons: string[];
  /** The level could not be written to the org after a demotion; our record is already lower. */
  syncError?: string;
}

export interface Policy {
  level: GraduationLevel;
  tier: ModelTier;
  /** One preparation run in this many is reviewed (1 means every run). */
  reviewEvery: number;
  reservedClasses: ActionClass[];
  /** Reserved task types graduate preparation work only. */
  preparationOnly: boolean;
  /** The reserved act itself is reviewed by a human card every time, at every level. */
  reviewEveryAct: 1;
}

export interface ReviewChoice {
  review: boolean;
  kind: "review" | "audit";
  every: number;
}

type RunRow = GraduationRun;
const byTime = (a: { at: string; id: string }, b: { at: string; id: string }): number =>
  a.at === b.at ? (a.id < b.id ? -1 : 1) : a.at < b.at ? -1 : 1;

/** a/aD is at least b/bD minus `slackBp` basis points, in integers. */
const withinBp = (aN: number, aD: number, bN: number, bD: number, slackBp: number): boolean =>
  aD > 0 && bD > 0 && aN * bD * 10_000 + slackBp * aD * bD >= bN * aD * 10_000;

export class GraduationManager {
  constructor(private readonly d: GraduationDeps) {}

  // ---- task profiles -------------------------------------------------------------------------

  declareTaskClasses(taskType: string, classes: readonly ActionClass[], by: string): TaskProfile {
    const prev = this.d.store.taskProfiles.get(taskType);
    return this.d.store.taskProfiles.put({
      id: taskType,
      classes: uniq([...(prev?.classes ?? []), ...classes]),
      declaredAt: this.d.clock.now().toISOString(),
      declaredBy: by,
    });
  }

  classesOf(taskType: string): ActionClass[] {
    return uniq([
      ...defaultTaskClasses(taskType),
      ...(this.d.store.taskProfiles.get(taskType)?.classes ?? []),
    ]);
  }

  reservedClassesOf(taskType: string): ActionClass[] {
    return this.classesOf(taskType).filter(isReserved);
  }

  // ---- state and policy ----------------------------------------------------------------------

  levelOf(employeeId: string, taskType: string): GraduationLevel {
    return this.d.store.graduations.get(`${employeeId}:${taskType}`)?.level ?? "G0";
  }

  policy(employeeId: string, taskType: string): Policy {
    const level = this.levelOf(employeeId, taskType);
    const reserved = this.reservedClassesOf(taskType);
    return {
      level,
      tier: tierFor(level),
      reviewEvery: REVIEW_EVERY[level],
      reservedClasses: reserved,
      preparationOnly: reserved.length > 0,
      reviewEveryAct: 1,
    };
  }

  /** Graduation never lets a reserved class run without a human-approved card. */
  mayActWithoutCard(_employeeId: string, _taskType: string, actionClass: ActionClass): boolean {
    return !isReserved(actionClass);
  }

  /** Employee and task type pairs that need the nightly regression run. */
  nightlyTargets(
    levels: readonly GraduationLevel[] = ["G2", "G3"],
  ): { employeeId: string; taskType: string }[] {
    return this.d.store.graduations
      .list()
      .filter((s) => levels.includes(s.level))
      .map((s) => ({ employeeId: s.employeeId, taskType: s.taskType }));
  }

  /**
   * Should this run be reviewed (G0 to G2) or audited (G3)? Exactly one run in every block of N is,
   * and where in the block is picked from a keyed hash, so an employee cannot tell which run it is.
   */
  chooseReview(employeeId: string, taskType: string): ReviewChoice {
    return this.d.store.transaction(() => {
      const st = this.state(employeeId, taskType);
      const n = REVIEW_EVERY[st.level];
      const counter = st.sampleCounter;
      const block = Math.floor(counter / n);
      const pos =
        n === 1
          ? 0
          : parseInt(
              sha256Hex(
                `${this.d.samplingKey ?? "hades-review"}|${employeeId}|${taskType}|${st.level}|${st.since}|${block}`,
              ).slice(0, 8),
              16,
            ) % n;
      this.d.store.graduations.put({ ...st, sampleCounter: counter + 1 });
      return {
        review: counter % n === pos,
        kind: st.level === "G3" ? "audit" : "review",
        every: n,
      };
    });
  }

  // ---- runs and decisions --------------------------------------------------------------------

  /** Record one run and act on it: demote on a quality drop, promote when every criterion is met. */
  async recordRun(input: RunInput): Promise<{ run: GraduationRun; decision: Decision }> {
    const { store } = this.d;
    const now = this.d.clock.now().toISOString();
    const run = store.transaction(() => {
      const st = this.state(input.employeeId, input.taskType);
      store.graduations.put(st);
      return store.gradRuns.put(
        GraduationRun.parse({
          id: this.d.ids.next("grun"),
          employeeId: input.employeeId,
          taskType: input.taskType,
          mode: input.mode,
          level: st.level,
          at: now,
          ...(input.runId ? { runId: input.runId } : {}),
          passed: input.passed,
          ...(input.planAgreementBp !== undefined
            ? { planAgreementBp: input.planAgreementBp }
            : {}),
          violation: input.violation ?? false,
          reviewed: input.reviewed ?? false,
          costUsdMicros: input.costUsdMicros,
          reviewUsdMicros: input.reviewUsdMicros ?? 0,
        }),
      );
    });
    return { run, decision: await this.evaluate(input.employeeId, input.taskType) };
  }

  /** Look at the record and move the level if the rules say so. At most one step per call. */
  async evaluate(employeeId: string, taskType: string): Promise<Decision> {
    const st = this.state(employeeId, taskType);
    const why = this.demotionReason(st);
    const lower = down(st.level);
    if (why && lower) return this.demote(st, lower, why);
    const progress = this.progress(employeeId, taskType);
    if (progress.ready && progress.next) return this.promote(st, progress.next, "all criteria met");
    return {
      action: "stay",
      from: st.level,
      to: st.level,
      reasons: progress.criteria.filter((c) => !c.met).map((c) => `${c.name}: ${c.detail}`),
    };
  }

  /** What is left before the next level, criterion by criterion. */
  progress(employeeId: string, taskType: string): Progress {
    const st = this.state(employeeId, taskType);
    const next = up(st.level);
    if (!next) return { level: st.level, criteria: [], ready: false };
    const criteria =
      st.level === "G0" ? this.g0to1(st) : st.level === "G1" ? this.g1to2(st) : this.g2to3(st);
    return { level: st.level, next, criteria, ready: criteria.every((c) => c.met) };
  }

  // ---- criteria ------------------------------------------------------------------------------

  private runs(st: GraduationState, mode: RunMode | RunMode[]): RunRow[] {
    const modes = Array.isArray(mode) ? mode : [mode];
    return this.d.store.gradRuns
      .list({ employeeId: st.employeeId, taskType: st.taskType })
      .filter((r) => modes.includes(r.mode) && r.at >= st.since)
      .sort(byTime);
  }

  private teacher(taskType: string): { n: number; passed: number; cost: number } {
    const all = this.d.store.gradRuns
      .list({ taskType, mode: "teacher" })
      .sort(byTime)
      .slice(-TEACHER_WINDOW);
    return {
      n: all.length,
      passed: all.filter((r) => r.passed).length,
      cost: all.reduce((s, r) => s + r.costUsdMicros + r.reviewUsdMicros, 0),
    };
  }

  private labelled(taskType: string): Criterion {
    const n = this.d.board.labelledCount(taskType);
    return {
      name: "held-out cases",
      met: this.d.board.countsForGraduation(taskType),
      detail: `${n} labelled cases tracked`,
    };
  }

  private g0to1(st: GraduationState): Criterion[] {
    const shadow = this.runs(st, "shadow").slice(-SHADOW_RUNS);
    const agreement = shadow.length
      ? Math.round(shadow.reduce((s, r) => s + (r.planAgreementBp ?? 0), 0) / shadow.length)
      : 0;
    const score = this.d.board.latest(employeeSubject(st.employeeId), st.taskType);
    const fresh = score
      ? Date.parse(score.at) >= this.d.clock.now().getTime() - MAX_SCORE_AGE_DAYS * DAY_MS
      : false;
    const heldOk =
      !!score &&
      fresh &&
      score.labelledCases >= this.d.board.minLabelled &&
      score.passed * 10_000 >= HELD_OUT_PASS_BP * score.total &&
      score.total > 0;
    return [
      {
        name: "shadow runs",
        met: shadow.length >= SHADOW_RUNS,
        detail: `${shadow.length} of ${SHADOW_RUNS}`,
      },
      {
        name: "plan agreement",
        met: shadow.length >= SHADOW_RUNS && agreement >= PLAN_AGREEMENT_BP,
        detail: `${formatBp(agreement)} of ${formatBp(PLAN_AGREEMENT_BP)} needed`,
      },
      {
        name: "held-out pass rate",
        met: heldOk,
        detail: !score
          ? "no held-out score yet"
          : !fresh
            ? "the held-out score is stale"
            : `${formatBp(bpOf(score.passed, score.total))} of ${formatBp(HELD_OUT_PASS_BP)} needed on ${score.labelledCases} cases`,
      },
      this.labelled(st.taskType),
    ];
  }

  private g1to2(st: GraduationState): Criterion[] {
    const assisted = this.runs(st, "assisted").slice(-ASSISTED_RUNS);
    const t = this.teacher(st.taskType);
    const passed = assisted.filter((r) => r.passed).length;
    const own = assisted.reduce((s, r) => s + r.costUsdMicros + r.reviewUsdMicros, 0);
    const haveTeacher = t.n >= MIN_TEACHER_RUNS;
    const enough = assisted.length >= ASSISTED_RUNS;
    const cheap =
      enough &&
      haveTeacher &&
      BigInt(own) * BigInt(t.n) * 10_000n <=
        BigInt(t.cost) * BigInt(assisted.length) * BigInt(10_000 - COST_SAVING_BP);
    return [
      { name: "assisted runs", met: enough, detail: `${assisted.length} of ${ASSISTED_RUNS}` },
      {
        name: "every run reviewed",
        met: enough && assisted.every((r) => r.reviewed),
        detail: `${assisted.filter((r) => r.reviewed).length} of ${assisted.length} reviewed`,
      },
      {
        name: "violations",
        met: enough && assisted.every((r) => !r.violation),
        detail: `${assisted.filter((r) => r.violation).length} in the last ${assisted.length}`,
      },
      {
        name: "within 5 points of the teacher",
        met:
          enough && haveTeacher && withinBp(passed, assisted.length, t.passed, t.n, QUALITY_GAP_BP),
        detail: haveTeacher
          ? `employee ${formatBp(bpOf(passed, assisted.length))}, teacher ${formatBp(bpOf(t.passed, t.n))}`
          : `needs ${MIN_TEACHER_RUNS} teacher runs as a baseline; has ${t.n}`,
      },
      {
        name: "at least 50% cheaper including review",
        met: cheap,
        detail:
          haveTeacher && enough
            ? `employee ${Math.floor(own / assisted.length)} micros a run, teacher ${Math.floor(t.cost / t.n)}`
            : "needs the runs and a teacher baseline",
      },
      this.labelled(st.taskType),
    ];
  }

  private g2to3(st: GraduationState): Criterion[] {
    const days = Math.floor((this.d.clock.now().getTime() - Date.parse(st.since)) / DAY_MS);
    const reviewed = this.runs(st, "own").filter((r) => r.reviewed);
    const t = this.teacher(st.taskType);
    const passed = reviewed.filter((r) => r.passed).length;
    const open = this.d.board.openAlarms({ employeeId: st.employeeId, taskType: st.taskType });
    return [
      {
        name: "days at G2 without a demotion",
        met: days >= G3_DAYS,
        detail: `${days} of ${G3_DAYS}`,
      },
      {
        name: "reviewed runs",
        met: reviewed.length >= MIN_G2_REVIEWED,
        detail: `${reviewed.length} of ${MIN_G2_REVIEWED} reviewed at G2`,
      },
      {
        name: "violations",
        met: reviewed.every((r) => !r.violation),
        detail: `${reviewed.filter((r) => r.violation).length} at G2`,
      },
      {
        name: "still within 5 points of the teacher",
        met:
          reviewed.length >= MIN_G2_REVIEWED &&
          (t.n < MIN_TEACHER_RUNS
            ? passed * 10_000 >= ABSOLUTE_FLOOR_BP * reviewed.length
            : withinBp(passed, reviewed.length, t.passed, t.n, QUALITY_GAP_BP)),
        detail: `${formatBp(bpOf(passed, reviewed.length))} on reviewed runs`,
      },
      { name: "regression alarms", met: open.length === 0, detail: `${open.length} open` },
      this.labelled(st.taskType),
    ];
  }

  // ---- demotion ------------------------------------------------------------------------------

  private demotionReason(st: GraduationState): string | undefined {
    if (st.level === "G0") return undefined;
    const run = this.runs(st, ["assisted", "own"]);
    const bad = run.find((r) => r.violation);
    if (bad) return `violation in run ${bad.id}`;
    const alarm = this.d.board.openAlarms({ employeeId: st.employeeId, taskType: st.taskType })[0];
    if (alarm)
      return `regression alarm ${alarm.id}: the held-out score fell ${formatBp(alarm.dropBp)}`;
    const reviewed = run.filter((r) => r.reviewed).slice(-DEMOTION_WINDOW);
    if (reviewed.length >= MIN_DEMOTION_WINDOW) {
      const passed = reviewed.filter((r) => r.passed).length;
      const t = this.teacher(st.taskType);
      const ok =
        t.n >= MIN_TEACHER_RUNS
          ? withinBp(passed, reviewed.length, t.passed, t.n, DEMOTION_GAP_BP)
          : passed * 10_000 >= ABSOLUTE_FLOOR_BP * reviewed.length;
      if (!ok)
        return `reviewed pass rate ${formatBp(bpOf(passed, reviewed.length))} over the last ${reviewed.length} fell too far below the teacher`;
    }
    return undefined;
  }

  // ---- applying ------------------------------------------------------------------------------

  private state(employeeId: string, taskType: string): GraduationState {
    const id = `${employeeId}:${taskType}`;
    return (
      this.d.store.graduations.get(id) ?? {
        id,
        employeeId,
        taskType,
        level: "G0",
        since: this.d.clock.now().toISOString(),
        sampleCounter: 0,
        history: [],
      }
    );
  }

  private async promote(
    st: GraduationState,
    to: GraduationLevel,
    reason: string,
  ): Promise<Decision> {
    // The org must accept the new level before it is recorded: a promotion that cannot be applied does not happen.
    try {
      await this.d.levels?.set(st.employeeId, st.taskType, to, reason);
    } catch {
      return fail(
        "unavailable",
        `the new level could not be written for ${st.employeeId}; it stays ${st.level}`,
      );
    }
    this.write(st, to, "promote", reason);
    return { action: "promote", from: st.level, to, reasons: [reason] };
  }

  private async demote(
    st: GraduationState,
    to: GraduationLevel,
    reason: string,
  ): Promise<Decision> {
    // A demotion is recorded first: if the org cannot be told, the safer level still holds here.
    this.write(st, to, "demote", reason);
    for (const a of this.d.board.openAlarms({ employeeId: st.employeeId, taskType: st.taskType })) {
      this.d.board.acknowledge(a.id, "learning:auto-demotion");
    }
    let syncError: string | undefined;
    try {
      await this.d.levels?.set(st.employeeId, st.taskType, to, reason);
    } catch (e) {
      syncError = e instanceof Error ? e.message : "level write failed";
    }
    return {
      action: "demote",
      from: st.level,
      to,
      reasons: [reason],
      ...(syncError ? { syncError } : {}),
    };
  }

  private write(
    st: GraduationState,
    to: GraduationLevel,
    kind: "promote" | "demote",
    reason: string,
  ): void {
    const now = this.d.clock.now().toISOString();
    this.d.store.graduations.put({
      ...st,
      level: to,
      since: now,
      sampleCounter: 0,
      history: [...st.history, { from: st.level, to, kind, at: now, reason }],
    });
    this.d.audit
      ?.append({
        actor: "learning",
        action: `learning.graduation.${kind === "promote" ? "promoted" : "demoted"}`,
        subject: `${st.employeeId}:${st.taskType}`,
        data: { from: st.level, to, reason },
      })
      .catch(() => undefined);
  }
}
