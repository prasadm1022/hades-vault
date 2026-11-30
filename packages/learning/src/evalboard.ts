import type { AuditPort, ClockPort, Executor, IdPort } from "@hades/schemas";
import {
  EvalCheck,
  runSkillEval,
  type CompleteFn,
  type EvalReport,
  type PriceFn,
} from "@hades/skills";
import type { z } from "zod";
import { fail } from "./errors";
import { EvalScore, HeldOutCase, RegressionAlarm } from "./records";
import type { LearningStore } from "./store";
import { DEFAULT_TERMS, type TermsTable } from "./terms";
import { bpOf } from "./util";

/*
 * HV-074: held-out cases per task type, scores over time and the regression alarm.
 *
 * A held-out case is a labelled input with deterministic checks. Cases are never shown to anything
 * that learns from runs: a run that became a case cannot feed distillation, and a run that fed a
 * candidate cannot become a case. Scores are integers (passed of total) and every comparison is done
 * in integers, so "a drop of more than 5 points" is exact at the boundary.
 */

/** Cases that must be tracked for a task type before a graduation decision counts. */
export const MIN_LABELLED_CASES = 30;
/** A drop larger than this many basis points (5 points) raises an alarm. */
export const REGRESSION_DROP_BP = 500;

/** A check as a caller writes it: defaults such as `caseSensitive` may be left out. */
export type CheckInput = z.input<typeof EvalCheck>;

export const employeeSubject = (employeeId: string): string => `employee:${employeeId}`;
export const candidateSubject = (candidateId: string): string => `candidate:${candidateId}`;
export const noteSubject = (employeeId: string, taskType: string, version: number): string =>
  `note:${employeeId}:${taskType}:${version}`;

/** What the model is run as: the employee's own context (strategy notes, skills) or a candidate skill. */
export interface BrainContext {
  name: string;
  version: string;
  body: string;
}

export interface NewCase {
  id?: string;
  taskType: string;
  input: string;
  checks: CheckInput[];
  source: HeldOutCase["source"];
  golden?: boolean;
  addedBy: string;
  fromTraceId?: string;
  /** Who produced the expected answer. Required for `teacher-verified`; the terms gate must allow it. */
  provenance?: Executor;
}

export interface RunOptions {
  taskType: string;
  subject: string;
  employeeId?: string;
  kind: EvalScore["kind"];
  brain: BrainContext;
  complete: CompleteFn;
  model?: string;
  /** Run only the golden subset (strategy-note gate). */
  goldenOnly?: boolean;
  maxTokens?: number;
}

export interface EvalRunResult {
  score: EvalScore;
  report: EvalReport;
  /** Set when this score fell more than the limit below the previous one. */
  alarm?: RegressionAlarm;
}

export interface NightlyTarget {
  employeeId: string;
  taskType: string;
  brain: BrainContext;
  complete: CompleteFn;
  model?: string;
}

export interface NightlyOutcome {
  employeeId: string;
  taskType: string;
  score?: EvalScore;
  alarm?: RegressionAlarm;
  error?: string;
}

export interface EvalBoardDeps {
  store: LearningStore;
  clock: ClockPort;
  ids: IdPort;
  audit?: AuditPort;
  /** Integer USD micros per model response, so eval spend is metered. */
  price?: PriceFn;
  terms?: TermsTable;
  minLabelled?: number;
  dropBp?: number;
}

export class EvalBoard {
  /** Labelled cases a task type needs before a graduation decision counts. */
  readonly minLabelled: number;
  private readonly dropBp: number;

  constructor(private readonly d: EvalBoardDeps) {
    this.minLabelled = d.minLabelled ?? MIN_LABELLED_CASES;
    this.dropBp = d.dropBp ?? REGRESSION_DROP_BP;
  }

  addCase(c: NewCase): HeldOutCase {
    const { store } = this.d;
    if (c.source === "teacher-verified") {
      if (!c.provenance)
        fail("invalid-input", "a teacher-verified case needs the executor that produced it");
      const gate = (this.d.terms ?? DEFAULT_TERMS).canRecord(c.provenance as Executor);
      if (!gate.allowed) fail("blocked", `teacher-verified case refused: ${gate.reason}`);
    }
    if (c.fromTraceId) {
      const used = store.candidates
        .list()
        .some((x) => x.sourceTraceIds.includes(c.fromTraceId as string));
      if (used)
        fail(
          "conflict",
          `trace ${c.fromTraceId} was used to distil a candidate and cannot be a held-out case`,
        );
    }
    const id = c.id ?? this.d.ids.next("case");
    if (store.cases.get(id)) fail("conflict", `case ${id} already exists`);
    return store.cases.put(
      HeldOutCase.parse({
        id,
        taskType: c.taskType,
        input: c.input,
        checks: c.checks,
        source: c.source,
        golden: c.golden ?? false,
        labelledAt: this.d.clock.now().toISOString(),
        addedBy: c.addedBy,
        ...(c.fromTraceId ? { fromTraceId: c.fromTraceId } : {}),
      }),
    );
  }

  cases(taskType: string, opts: { golden?: boolean } = {}): HeldOutCase[] {
    return this.d.store.cases.list({ taskType, ...(opts.golden ? { golden: true } : {}) });
  }

  labelledCount(taskType: string): number {
    return this.d.store.cases.list({ taskType }).length;
  }

  /** Are there enough labelled cases for a score on this task type to count toward graduation? */
  countsForGraduation(taskType: string): boolean {
    return this.labelledCount(taskType) >= this.minLabelled;
  }

  history(subject: string, taskType: string): EvalScore[] {
    return this.d.store.scores
      .list({ subject, taskType })
      .sort((a, b) => (a.at === b.at ? (a.id < b.id ? -1 : 1) : a.at < b.at ? -1 : 1));
  }

  latest(subject: string, taskType: string): EvalScore | undefined {
    return this.history(subject, taskType).at(-1);
  }

  openAlarms(
    filter: { employeeId?: string; taskType?: string; subject?: string } = {},
  ): RegressionAlarm[] {
    return this.d.store.alarms.list({ status: "open", ...filter });
  }

  acknowledge(alarmId: string, by: string): RegressionAlarm {
    const a = this.d.store.alarms.require(alarmId);
    return this.d.store.alarms.put({ ...a, status: "acknowledged", acknowledgedBy: by });
  }

  /** Run the held-out cases for a task type through `complete` and record the score. */
  async run(o: RunOptions): Promise<EvalRunResult> {
    const cases = this.cases(o.taskType, o.goldenOnly ? { golden: true } : {});
    if (cases.length === 0) {
      return fail("blocked", `no ${o.goldenOnly ? "golden " : ""}held-out cases for ${o.taskType}`);
    }
    const report = await runSkillEval({
      skill: { manifest: { name: o.brain.name, version: o.brain.version }, body: o.brain.body },
      cases: cases.map((c) => ({ id: c.id, input: c.input, checks: c.checks })),
      complete: o.complete,
      ...(o.model ? { model: o.model } : {}),
      ...(o.maxTokens ? { maxTokens: o.maxTokens } : {}),
      ...(this.d.price ? { price: this.d.price } : {}),
    });
    const score = this.d.store.scores.put(
      EvalScore.parse({
        id: this.d.ids.next("score"),
        taskType: o.taskType,
        subject: o.subject,
        ...(o.employeeId ? { employeeId: o.employeeId } : {}),
        kind: o.kind,
        at: this.d.clock.now().toISOString(),
        total: report.total,
        passed: report.passed,
        labelledCases: this.labelledCount(o.taskType),
        costUsdMicros: report.costUsdMicros,
        model: report.model,
      }),
    );
    // Golden-set runs compare a new note version against the live one elsewhere; they do not alarm.
    const alarm = o.kind === "golden" ? undefined : this.compare(score);
    return { score, report, ...(alarm ? { alarm } : {}) };
  }

  /** Re-score every target and report the ones that regressed. One target failing does not stop the rest. */
  async nightly(targets: readonly NightlyTarget[]): Promise<NightlyOutcome[]> {
    const out: NightlyOutcome[] = [];
    for (const t of targets) {
      try {
        const r = await this.run({
          taskType: t.taskType,
          subject: employeeSubject(t.employeeId),
          employeeId: t.employeeId,
          kind: "nightly",
          brain: t.brain,
          complete: t.complete,
          ...(t.model ? { model: t.model } : {}),
        });
        out.push({
          employeeId: t.employeeId,
          taskType: t.taskType,
          score: r.score,
          ...(r.alarm ? { alarm: r.alarm } : {}),
        });
      } catch (e) {
        out.push({
          employeeId: t.employeeId,
          taskType: t.taskType,
          error: e instanceof Error ? e.message : "failed",
        });
      }
    }
    return out;
  }

  /** Compare a score with the one before it for the same subject and task type. */
  private compare(cur: EvalScore): RegressionAlarm | undefined {
    const prev = this.history(cur.subject, cur.taskType)
      .filter((s) => s.id !== cur.id && s.kind !== "golden" && s.at <= cur.at)
      .at(-1);
    if (!prev || prev.total === 0 || cur.total === 0) return undefined;
    // (prev.passed/prev.total - cur.passed/cur.total) * 10000 > dropBp, in integers.
    const lhs = (prev.passed * cur.total - cur.passed * prev.total) * 10_000;
    if (lhs <= this.dropBp * prev.total * cur.total) return undefined;
    const alarm = this.d.store.alarms.put(
      RegressionAlarm.parse({
        id: this.d.ids.next("alarm"),
        taskType: cur.taskType,
        subject: cur.subject,
        ...(cur.employeeId ? { employeeId: cur.employeeId } : {}),
        at: cur.at,
        previousScoreId: prev.id,
        currentScoreId: cur.id,
        previousBp: bpOf(prev.passed, prev.total),
        currentBp: bpOf(cur.passed, cur.total),
        dropBp: Math.max(1, bpOf(prev.passed, prev.total) - bpOf(cur.passed, cur.total)),
        status: "open",
      }),
    );
    this.d.audit
      ?.append({
        actor: "learning",
        action: "learning.eval.regression",
        subject: cur.subject,
        data: { taskType: cur.taskType, alarmId: alarm.id, dropBp: alarm.dropBp },
      })
      .catch(() => undefined);
    return alarm;
  }
}
