import { z } from "zod";
import { ActionClass, Id, IsoTimestamp, Money, Sha256Hex, Taint } from "./common.js";
import { DepartmentId } from "./org.js";

export const GoalSource = z.enum(["console", "coding-agent", "api", "schedule", "internal"]);

/** Goals that arrive through a coding agent are always drafts: that session may have read hostile content. */
export const Goal = z.object({
  id: Id,
  text: z.string().min(1),
  source: GoalSource,
  status: z.enum(["draft", "charter-proposed", "confirmed", "active", "completed", "cancelled"]),
  taint: Taint,
  createdAt: IsoTimestamp,
});
export type Goal = z.infer<typeof Goal>;

export const Charter = z.object({
  id: Id,
  goalId: Id,
  title: z.string(),
  objectives: z.array(z.string()).min(1),
  constraints: z.array(z.string()).default([]),
  successCriteria: z.array(z.string()).min(1),
  /** 1 is highest. Conflicts resolve by priority, then deadline; ties go to the user. */
  priority: z.int().min(1).max(5),
  deadline: IsoTimestamp.optional(),
  budget: Money.optional(),
  leadDepartment: DepartmentId,
  supportingDepartments: z.array(DepartmentId).default([]),
  status: z.enum(["draft", "confirmed", "active", "signed-off", "cancelled"]),
  confirmedAt: IsoTimestamp.optional(),
  signedOffAt: IsoTimestamp.optional(),
});
export type Charter = z.infer<typeof Charter>;

/** Every team runs this loop. */
export const SopStage = z.enum(["brief", "plan", "build", "verify", "review", "deliver", "retro"]);
export type SopStage = z.infer<typeof SopStage>;

export const Evidence = z.object({
  kind: z.enum(["test-run", "diff", "report", "citation", "scan", "approval", "log"]),
  ref: z.string(),
  summary: z.string(),
  hash: Sha256Hex.optional(),
  at: IsoTimestamp,
});
export type Evidence = z.infer<typeof Evidence>;

export const TicketStatus = z.enum([
  "open",
  "in-progress",
  "blocked",
  "in-review",
  "done",
  "cancelled",
]);

export const MAX_FIX_ROUNDS = 3;

export const WorkTicket = z.object({
  id: Id,
  charterId: Id,
  parentId: Id.optional(),
  title: z.string(),
  description: z.string(),
  department: DepartmentId,
  teamId: Id.optional(),
  assigneeId: Id.optional(),
  /** Key the learning plane groups runs by, e.g. "software-development.lint-fix". */
  taskType: z.string().regex(/^[a-z0-9-]+\.[a-z0-9-]+$/),
  stage: SopStage,
  status: TicketStatus,
  dependsOn: z.array(Id).default([]),
  acceptance: z.array(z.string()).default([]),
  evidence: z.array(Evidence).default([]),
  fixRounds: z.int().min(0).max(MAX_FIX_ROUNDS).default(0),
  /** Action classes the work may need, so reserved ones can be planned for. */
  actionClasses: z.array(ActionClass).default([]),
  createdAt: IsoTimestamp,
  updatedAt: IsoTimestamp,
});
export type WorkTicket = z.infer<typeof WorkTicket>;
