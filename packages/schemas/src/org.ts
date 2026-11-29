import { z } from "zod";
import { Id, IsoTimestamp, Money } from "./common.js";
import { Grant } from "./vault.js";

export const DepartmentId = z.enum([
  "executive",
  "software-development",
  "research-development",
  "hr",
  "ops",
  "security",
  "finance",
  "qa-audit",
  "data",
  "legal-compliance",
  "marketing",
  "treasury-trading",
  "sales-support",
]);
export type DepartmentId = z.infer<typeof DepartmentId>;

/** Which brain does the work: the external teacher, a self-hosted specialist, or the employee's own. */
export const ModelTier = z.enum(["teacher", "specialist", "own"]);
export type ModelTier = z.infer<typeof ModelTier>;

export const Wave = z.union([z.literal(1), z.literal(2), z.literal(3)]);

export const RoleTemplate = z.object({
  id: Id,
  title: z.string(),
  department: DepartmentId,
  team: z.string(),
  description: z.string(),
  /** Skill names seeded for a new employee in this role. */
  defaultSkills: z.array(z.string()).default([]),
  /** The role's hands before narrowing by skill, ticket and department ceiling. */
  defaultGrants: z.array(Grant).default([]),
  defaultTier: ModelTier.default("teacher"),
});
export type RoleTemplate = z.infer<typeof RoleTemplate>;

export const DepartmentSpec = z.object({
  id: DepartmentId,
  title: z.string(),
  wave: Wave,
  arrivesWeek: z.int().positive(),
  teams: z.array(z.object({ name: z.string(), roles: z.array(Id) })),
  guardrails: z.array(z.string()),
  /** Departments that can veto releases or actions; only the user can override. */
  hasVeto: z.boolean().default(false),
  /** Hands never exceed this, whatever the role or skill asks for. */
  ceiling: z.array(Grant),
});
export type DepartmentSpec = z.infer<typeof DepartmentSpec>;

export const EmployeeStatus = z.enum(["active", "probation", "retired"]);

export const Employee = z.object({
  id: Id,
  name: z.string(),
  roleId: Id,
  department: DepartmentId,
  teamId: Id.optional(),
  brain: z.object({
    tier: ModelTier,
    /** Teacher provider and plan, e.g. "claude-code:api". */
    teacherRef: z.string().optional(),
    modelRef: z.string().optional(),
    strategyNotesVersion: z.int().nonnegative().default(0),
    skills: z.array(z.string()).default([]),
  }),
  hands: z.object({ grants: z.array(Grant) }),
  status: EmployeeStatus,
  /** Reviews failed; retire after 2, or on any guardrail breach. */
  failedReviews: z.int().nonnegative().default(0),
  hiredAt: IsoTimestamp,
});
export type Employee = z.infer<typeof Employee>;

export const Team = z.object({
  id: Id,
  department: DepartmentId,
  name: z.string(),
  /** Project manager employee. */
  leadId: Id,
  memberIds: z.array(Id),
  charterId: Id.optional(),
  status: z.enum(["active", "dissolved"]),
  createdAt: IsoTimestamp,
});
export type Team = z.infer<typeof Team>;

export const BudgetEnvelope = z.object({
  id: Id,
  scope: z.union([z.literal("company"), DepartmentId]),
  /** Calendar month, YYYY-MM. */
  period: z.string().regex(/^\d{4}-\d{2}$/),
  allocated: Money,
  spent: Money,
  /** Net change moved in or out by the core this month; capped at 20% of the original allocation. */
  movedNetMinor: z
    .string()
    .regex(/^-?\d+$/)
    .default("0"),
});
export type BudgetEnvelope = z.infer<typeof BudgetEnvelope>;
