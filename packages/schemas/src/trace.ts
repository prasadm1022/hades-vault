import { z } from "zod";
import { Id, IsoTimestamp, Taint } from "./common.js";
import { ModelTier } from "./org.js";

/** The trace schema is frozen at version 1 (gate P0). Additive changes need a new version. */
export const TRACE_SCHEMA_VERSION = 1;

export const Executor = z.object({
  kind: ModelTier,
  provider: z.string(),
  /** Plan or terms tier, e.g. "api", "enterprise". */
  plan: z.string(),
  model: z.string(),
});
export type Executor = z.infer<typeof Executor>;

export const TraceStep = z.object({
  index: z.int().nonnegative(),
  type: z.enum(["model", "tool", "approval", "note"]),
  /** Scrubbed of secrets before it is written. */
  summary: z.string(),
  tool: z.string().optional(),
  args: z.unknown().optional(),
  resultSummary: z.string().optional(),
  tainted: z.boolean().default(false),
  at: IsoTimestamp,
});
export type TraceStep = z.infer<typeof TraceStep>;

export const Trace = z.object({
  schemaVersion: z.literal(TRACE_SCHEMA_VERSION),
  id: Id,
  runId: Id,
  ticketId: Id.optional(),
  employeeId: Id,
  taskType: z.string(),
  executor: Executor,
  steps: z.array(TraceStep),
  outcome: z.enum(["success", "failure", "aborted", "partial"]),
  cost: z.object({
    inputTokens: z.int().nonnegative(),
    outputTokens: z.int().nonnegative(),
    usdMicros: z.int().nonnegative(),
  }),
  taint: Taint,
  /** May this trace be used to distil skills or train weights? Depends on provider terms. */
  trainingAllowed: z.boolean(),
  trainingBlockReason: z.string().optional(),
  scrubbed: z.literal(true),
  startedAt: IsoTimestamp,
  endedAt: IsoTimestamp,
});
export type Trace = z.infer<typeof Trace>;

export const Lesson = z.object({
  id: Id,
  traceId: Id,
  employeeId: Id,
  taskType: z.string(),
  kind: z.enum(["mistake", "pattern", "preference"]),
  text: z.string(),
  rootCause: z.string().optional(),
  status: z.enum(["proposed", "accepted", "rejected", "held"]),
  /** Trading lessons unlock only after the trade settles. */
  unlocksAt: IsoTimestamp.optional(),
  createdAt: IsoTimestamp,
});
export type Lesson = z.infer<typeof Lesson>;

/** G0 teacher executes; G1 employee executes, every run reviewed; G2 1 in 5 reviewed; G3 1 in 20 audited. */
export const GraduationLevel = z.enum(["G0", "G1", "G2", "G3"]);
export type GraduationLevel = z.infer<typeof GraduationLevel>;

export const ProviderTerms = z.object({
  provider: z.string(),
  plan: z.string(),
  automationAllowed: z.enum(["yes", "no", "unknown"]),
  distillationAllowed: z.enum(["yes", "no", "unknown"]),
  /** No teacher run is recorded for learning until counsel approves this provider and plan. */
  counselApproved: z.boolean(),
  counselApprovedAt: IsoTimestamp.optional(),
  sourceUrl: z.string().optional(),
  notes: z.string().default(""),
});
export type ProviderTerms = z.infer<typeof ProviderTerms>;
