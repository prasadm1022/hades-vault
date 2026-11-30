import {
  ApprovalKind,
  CLEAN_TAINT,
  DepartmentId,
  Evidence,
  GraduationLevel,
  Id,
  IsoTimestamp,
  SopStage,
  Taint,
  WorkTicket,
} from "@hades/schemas";
import { z } from "zod";

/**
 * Org-local records. Shared contracts stay in @hades/schemas; these add what the org core needs to
 * persist on top of them (contracts, SOP state, vetoes, the link from a card to what it decides).
 */

/** A ticket that crosses departments names who provides what to whom. */
export const TicketContract = z.object({
  provider: DepartmentId,
  consumer: DepartmentId,
  deliverable: z.string().min(1),
});
export type TicketContract = z.infer<typeof TicketContract>;

export const OrgTicket = WorkTicket.extend({ contract: TicketContract.optional() });
export type OrgTicket = z.infer<typeof OrgTicket>;

export const SopStatus = z.enum([
  "ready",
  "running",
  "awaiting-approval",
  "awaiting-budget",
  "blocked-veto",
  "escalated",
  "completed",
]);
export type SopStatus = z.infer<typeof SopStatus>;

export const SopHistoryEntry = z.object({
  stage: SopStage,
  outcome: z.enum(["pass", "fail", "missing-evidence", "needs-approval", "error"]),
  employeeId: Id.optional(),
  roleId: z.string().optional(),
  runId: Id.optional(),
  summary: z.string(),
  evidenceKinds: z.array(Evidence.shape.kind).default([]),
  /** Refs of the evidence this attempt recorded on the ticket. */
  evidenceRefs: z.array(z.string()).default([]),
  /** Run cost in USD micro-dollars. */
  costMicros: z.number().int().nonnegative().default(0),
  lessons: z.array(z.string()).default([]),
  at: IsoTimestamp,
});
export type SopHistoryEntry = z.infer<typeof SopHistoryEntry>;

export const SopRunState = z.object({
  /** One SOP run per ticket; the id is the ticket id. */
  id: Id,
  ticketId: Id,
  charterId: Id,
  teamId: Id,
  stage: SopStage,
  status: SopStatus,
  /** Bumped by every write; a step that finds it changed under it refuses to commit. */
  rev: z.int().nonnegative().default(0),
  /** The pack-provided SOP definition that adds to the built-in loop, if one applies. */
  definitionId: z.string().optional(),
  fixRounds: z.int().nonnegative(),
  /** A gateway card the run stopped on; the stage resumes when a human decides it. */
  pendingCardId: z.string().optional(),
  /** The org card asking the user what to do after the fix rounds ran out. */
  escalationCardId: z.string().optional(),
  /** Builder of the current round, so the reviewer can be someone else. */
  builderId: Id.optional(),
  /** Findings from the last failed attempt, passed to the next one. */
  findings: z.array(z.string()).default([]),
  /** Gateway cards a human approved for this ticket; the agent may retry its call with them. */
  approvedCardIds: z.array(z.string()).default([]),
  /** Taint accumulates over the run: the goal's, plus anything a run read. Only a human clears it. */
  taint: Taint.default(CLEAN_TAINT),
  history: z.array(SopHistoryEntry).default([]),
  updatedAt: IsoTimestamp,
});
export type SopRunState = z.infer<typeof SopRunState>;

export const Decision = z.object({
  id: Id,
  kind: z.enum(["routing", "conflict", "hr", "budget", "veto", "sop", "charter", "signoff"]),
  subject: z.string(),
  summary: z.string(),
  reasons: z.array(z.string()).default([]),
  data: z.record(z.string(), z.unknown()).default({}),
  at: IsoTimestamp,
});
export type Decision = z.infer<typeof Decision>;

export const Veto = z.object({
  id: Id,
  ticketId: Id,
  department: DepartmentId,
  raisedBy: z.string(),
  reason: z.string().min(1),
  /** `overridden` only ever comes from an approved veto-override card; the department's own retreat is `withdrawn`. */
  status: z.enum(["active", "overridden", "withdrawn"]),
  overrideCardId: z.string().optional(),
  createdAt: IsoTimestamp,
  resolvedAt: IsoTimestamp.optional(),
});
export type Veto = z.infer<typeof Veto>;

export const CardPurpose = z.enum([
  "charter-confirm",
  "signoff",
  "veto-override",
  "budget-move",
  "budget-increase",
  "conflict-tie",
  "routing",
  "escalation",
]);
export type CardPurpose = z.infer<typeof CardPurpose>;

/** What an approval card decides, so a decision can be applied once and checked against its hash. */
export const CardLink = z.object({
  id: z.string().min(1),
  kind: ApprovalKind,
  purpose: CardPurpose,
  subjectId: z.string(),
  tool: z.string(),
  argsHash: z.string(),
  payload: z.record(z.string(), z.unknown()).default({}),
  createdAt: IsoTimestamp,
  appliedAt: IsoTimestamp.optional(),
  outcome: z.enum(["approved", "denied", "expired"]).optional(),
});
export type CardLink = z.infer<typeof CardLink>;

/** Graduation level per employee and task type. Absent means G0 (the teacher executes). */
export const LevelRecord = z.object({
  id: z.string(),
  employeeId: Id,
  taskType: z.string(),
  level: GraduationLevel,
  updatedAt: IsoTimestamp,
});
export type LevelRecord = z.infer<typeof LevelRecord>;
