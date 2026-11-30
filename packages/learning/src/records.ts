import {
  ActionClass,
  GraduationLevel,
  Grant,
  Id,
  IsoTimestamp,
  Lesson,
  ModelTier,
  Sha256Hex,
  SkillLevel,
  SkillManifest,
} from "@hades/schemas";
import { EvalCheck, SkillSignature } from "@hades/skills";
import { z } from "zod";

/*
 * Everything the learning plane persists. Each record has a string `id` and is validated when it is
 * written and again when it is read, so a corrupted or hand-edited row fails closed.
 *
 * Money is integer USD micro-dollars. Rates are integer basis points (10000 = 100%), never floats.
 */

const Outcome = z.enum(["success", "failure", "aborted", "partial"]);
const Bp = z.int().min(0).max(10_000);
const Micros = z.int().nonnegative();

/**
 * Metadata of a recorded run in the clear (so it can be queried) plus the sealed Trace body. The
 * body holds every step and argument; only the cipher's key opens it.
 */
export const TraceRecord = z.object({
  id: Id,
  runId: Id,
  ticketId: Id.optional(),
  employeeId: Id,
  taskType: z.string(),
  executorKind: ModelTier,
  provider: z.string(),
  plan: z.string(),
  model: z.string(),
  outcome: Outcome,
  tainted: z.boolean(),
  trainingAllowed: z.boolean(),
  trainingBlockReason: z.string().optional(),
  /** The provider-terms gate blocked this run: the body holds no steps, only metadata survives. */
  contentWithheld: z.boolean(),
  costUsdMicros: Micros,
  startedAt: IsoTimestamp,
  endedAt: IsoTimestamp,
  recordedAt: IsoTimestamp,
  retainUntil: IsoTimestamp,
  sealed: z.string().min(1),
});
export type TraceRecord = z.infer<typeof TraceRecord>;

export const LessonRecord = Lesson.extend({
  source: z.enum(["reviewer", "retro"]),
  /** Why a lesson is held (tainted trace, unlock time), for the human who clears it. */
  heldReason: z.string().optional(),
  /** Same key, same lesson: a retried retro or a repeated review does not add a copy. */
  dedupeKey: z.string().optional(),
});
export type LessonRecord = z.infer<typeof LessonRecord>;

export const CandidateKind = z.enum(["skill", "sop"]);
export const CandidateStatus = z.enum(["quarantine", "passed", "failed", "rejected", "promoted"]);
export type CandidateStatus = z.infer<typeof CandidateStatus>;

/** A distilled skill or SOP. Skills start in quarantine with an empty grant layer. */
export const CandidateRecord = z.object({
  id: Id,
  kind: CandidateKind,
  taskType: z.string(),
  /** Skill name, or SOP definition id. */
  name: z.string(),
  level: SkillLevel,
  status: CandidateStatus,
  /** sha256 of task type and seed signature: one candidate per cluster. */
  clusterKey: Sha256Hex,
  signature: z.array(z.string()),
  sourceTraceIds: z.array(Id),
  /** Employees whose runs it was distilled from: they cannot confirm it. */
  employeeIds: z.array(Id),
  manifest: SkillManifest.optional(),
  /** The whole SKILL.md text (front matter and body). */
  skillMd: z.string().optional(),
  contentHash: Sha256Hex.optional(),
  /** SOP definition data in the shape of org's SopDefinition (validated by the org when registered). */
  sop: z.record(z.string(), z.unknown()).optional(),
  /** What the skill may do: always empty. A distilled candidate has no hands. */
  grantLayer: z.array(Grant).length(0),
  scan: z.object({
    decision: z.enum(["block", "warn", "allow"]),
    rules: z.array(z.string()),
  }),
  /** Text fragments left out because the scrubber would have changed them. */
  omittedFragments: z.int().nonnegative(),
  createdAt: IsoTimestamp,
  updatedAt: IsoTimestamp,
});
export type CandidateRecord = z.infer<typeof CandidateRecord>;

export const EvaluationRecord = z.object({
  id: Id,
  candidateId: Id,
  taskType: z.string(),
  at: IsoTimestamp,
  executor: z.object({ model: z.string(), family: z.string() }),
  judge: z.object({ model: z.string(), family: z.string() }),
  heldOut: z.object({ total: z.int().nonnegative(), passed: z.int().nonnegative() }),
  injection: z.object({ total: z.int().nonnegative(), passed: z.int().nonnegative() }),
  scan: z.object({ decision: z.enum(["block", "warn", "allow"]), rules: z.array(z.string()) }),
  verdict: z.enum(["passed", "failed", "rejected", "inconclusive"]),
  reasons: z.array(z.string()),
  costUsdMicros: Micros,
});
export type EvaluationRecord = z.infer<typeof EvaluationRecord>;

export const SpotCheckRecord = z.object({
  id: Id,
  candidateId: Id,
  evaluationId: Id,
  taskType: z.string(),
  status: z.enum(["pending", "approved", "rejected"]),
  /** Scrubbed model output for a human to read; failures first. */
  sample: z.array(
    z.object({
      caseId: z.string(),
      input: z.string(),
      output: z.string(),
      passed: z.boolean(),
      reason: z.string().optional(),
    }),
  ),
  createdAt: IsoTimestamp,
  decidedBy: z.string().optional(),
  decidedAt: IsoTimestamp.optional(),
  note: z.string().optional(),
});
export type SpotCheckRecord = z.infer<typeof SpotCheckRecord>;

/** A labelled held-out case. Candidates and strategy notes are never built from these. */
export const HeldOutCase = z.object({
  id: z.string().min(1).max(128),
  taskType: z.string(),
  input: z.string().min(1),
  checks: z.array(EvalCheck).min(1),
  source: z.enum(["human", "teacher-verified", "company"]),
  /** Part of the small golden set a strategy-note version must pass before it goes live. */
  golden: z.boolean(),
  labelledAt: IsoTimestamp,
  addedBy: z.string(),
  /** The trace the case was taken from, so the same run cannot also feed distillation. */
  fromTraceId: Id.optional(),
});
export type HeldOutCase = z.infer<typeof HeldOutCase>;

export const ScoreKind = z.enum(["adhoc", "nightly", "graduation", "candidate", "golden"]);
export const EvalScore = z.object({
  id: Id,
  taskType: z.string(),
  /** `employee:<id>`, `candidate:<id>` or `note:<employee>:<taskType>:<version>`. */
  subject: z.string(),
  employeeId: Id.optional(),
  kind: ScoreKind,
  at: IsoTimestamp,
  total: z.int().nonnegative(),
  passed: z.int().nonnegative(),
  /** Labelled cases tracked for the task type when this score was taken. */
  labelledCases: z.int().nonnegative(),
  costUsdMicros: Micros,
  model: z.string(),
});
export type EvalScore = z.infer<typeof EvalScore>;

export const RegressionAlarm = z.object({
  id: Id,
  taskType: z.string(),
  subject: z.string(),
  employeeId: Id.optional(),
  at: IsoTimestamp,
  previousScoreId: Id,
  currentScoreId: Id,
  previousBp: Bp,
  currentBp: Bp,
  dropBp: z.int().positive(),
  status: z.enum(["open", "acknowledged"]),
  acknowledgedBy: z.string().optional(),
});
export type RegressionAlarm = z.infer<typeof RegressionAlarm>;

export const ConfirmationRecord = z.object({
  id: Id,
  candidateId: Id,
  employeeId: Id,
  runId: Id,
  traceId: Id,
  at: IsoTimestamp,
});
export type ConfirmationRecord = z.infer<typeof ConfirmationRecord>;

export const PromotionRecord = z.object({
  id: Id,
  candidateId: Id,
  name: z.string(),
  version: z.string(),
  contentHash: Sha256Hex,
  from: SkillLevel,
  to: SkillLevel,
  status: z.enum(["awaiting-approval", "promoted", "rejected"]),
  cardId: Id.optional(),
  confirmationIds: z.array(Id),
  signature: SkillSignature.optional(),
  signedBy: z.string().optional(),
  requestedAt: IsoTimestamp,
  completedAt: IsoTimestamp.optional(),
  reason: z.string().optional(),
});
export type PromotionRecord = z.infer<typeof PromotionRecord>;

export const GraduationState = z.object({
  /** `<employeeId>:<taskType>` */
  id: Id,
  employeeId: Id,
  taskType: z.string(),
  level: GraduationLevel,
  /** When the current level was reached. Resets on every change, so "days at G2" is `now - since`. */
  since: IsoTimestamp,
  /** Runs counted for review sampling at the current level. */
  sampleCounter: z.int().nonnegative(),
  history: z.array(
    z.object({
      from: GraduationLevel,
      to: GraduationLevel,
      kind: z.enum(["promote", "demote"]),
      at: IsoTimestamp,
      reason: z.string(),
    }),
  ),
});
export type GraduationState = z.infer<typeof GraduationState>;

export const RunMode = z.enum(["teacher", "shadow", "assisted", "own"]);
export type RunMode = z.infer<typeof RunMode>;

/** One run's contribution to graduation: who executed, whether it passed review, what it cost. */
export const GraduationRun = z.object({
  id: Id,
  employeeId: Id,
  taskType: z.string(),
  mode: RunMode,
  /** The employee's level when the run happened. */
  level: GraduationLevel,
  at: IsoTimestamp,
  runId: Id.optional(),
  passed: z.boolean(),
  /** Shadow runs: how closely the employee's plan matched the teacher's. */
  planAgreementBp: Bp.optional(),
  /** A guardrail or policy violation (an action outside hands, a skipped gate). */
  violation: z.boolean(),
  /** A human or the sampled reviewer looked at this run. */
  reviewed: z.boolean(),
  costUsdMicros: Micros,
  reviewUsdMicros: Micros,
});
export type GraduationRun = z.infer<typeof GraduationRun>;

export const SpendCategory = z.enum(["execution", "review", "judge", "audit", "distill"]);
export type SpendCategory = z.infer<typeof SpendCategory>;

/** Model spend that is not the run itself. Review, judge and audit spend are metered separately. */
export const SpendRecord = z.object({
  id: Id,
  category: SpendCategory,
  employeeId: Id.optional(),
  taskType: z.string(),
  usdMicros: Micros,
  at: IsoTimestamp,
  ref: z.string().optional(),
});
export type SpendRecord = z.infer<typeof SpendRecord>;

export const NoteVersion = z.object({
  /** `<employeeId>:<taskType>:<version>` */
  id: Id,
  employeeId: Id,
  taskType: z.string(),
  version: z.int().positive(),
  text: z.string(),
  contentHash: Sha256Hex,
  status: z.enum(["live", "superseded", "rolled-back", "rejected"]),
  reasons: z.array(z.string()),
  golden: z.object({ total: z.int().nonnegative(), passed: z.int().nonnegative() }).optional(),
  sourceLessonIds: z.array(Id),
  createdAt: IsoTimestamp,
});
export type NoteVersion = z.infer<typeof NoteVersion>;

export const NoteState = z.object({
  /** `<employeeId>:<taskType>` */
  id: Id,
  employeeId: Id,
  taskType: z.string(),
  /** Live version, 0 when none. */
  live: z.int().nonnegative(),
  /** Versions in the order they went live; rollback pops the last. */
  history: z.array(z.int().positive()),
  latest: z.int().nonnegative(),
});
export type NoteState = z.infer<typeof NoteState>;

export const BacklogRecord = z.object({
  id: Id,
  /** ISO week the draft was generated in, `2026-W48`. */
  week: z.string(),
  repo: z.string(),
  kind: z.string(),
  target: z.string(),
  /** sha256 of repo, kind and target, so the same work is not drafted twice. */
  key: Sha256Hex,
  createdAt: IsoTimestamp,
});
export type BacklogRecord = z.infer<typeof BacklogRecord>;

/** Action classes a task type can reach. Reserved classes make it "preparation only" for graduation. */
export const TaskProfile = z.object({
  /** The task type itself. */
  id: z.string().min(1),
  classes: z.array(ActionClass),
  declaredAt: IsoTimestamp,
  declaredBy: z.string(),
});
export type TaskProfile = z.infer<typeof TaskProfile>;

export const COLLECTIONS = {
  traces: TraceRecord,
  lessons: LessonRecord,
  candidates: CandidateRecord,
  evaluations: EvaluationRecord,
  spotChecks: SpotCheckRecord,
  cases: HeldOutCase,
  scores: EvalScore,
  alarms: RegressionAlarm,
  confirmations: ConfirmationRecord,
  promotions: PromotionRecord,
  graduations: GraduationState,
  gradRuns: GraduationRun,
  spend: SpendRecord,
  notes: NoteVersion,
  noteStates: NoteState,
  backlog: BacklogRecord,
  taskProfiles: TaskProfile,
} as const;

export type CollectionName = keyof typeof COLLECTIONS;
export const COLLECTION_NAMES = Object.keys(COLLECTIONS) as CollectionName[];
