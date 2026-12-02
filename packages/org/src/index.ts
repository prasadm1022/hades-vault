/**
 * @hades/org: the company. Departments, employees and teams, goal intake and charters, the router,
 * HR, the SOP engine, budgets, vetoes and sign-off.
 *
 * Start with `createOrg(deps, opts)`, which wires every part over one store and one set of ports.
 * Everything that touches the outside world is a port from @hades/schemas (approvals, tokens, the
 * agent runner, audit, clock); this package imports no other implementation.
 */

// Wiring
export { createOrg } from "./org";
export type { Org, OrgOptions } from "./org";
export type { OrgDeps, LessonSink, LessonCandidate } from "./context";
export { DEFAULT_CARD_TTL_SECONDS } from "./context";
export { OrgError } from "./errors";
export type { OrgErrorCode } from "./errors";

// Stores
export { MemoryOrgStore } from "./store/memory";
export { SqliteOrgStore, ORG_MIGRATIONS } from "./store/sqlite";
export type { OrgStore, Collection, Where, CollectionName } from "./store/types";
export { COLLECTION_NAMES } from "./store/types";

// Org-local records
export {
  TicketContract,
  OrgTicket,
  SopStatus,
  SopHistoryEntry,
  SopRunState,
  Decision,
  Veto,
  CardPurpose,
  CardLink,
  LevelRecord,
} from "./model";

// Departments, roles, hands
export {
  DEPARTMENTS,
  DEPARTMENT_IDS,
  VETO_HOLDERS,
  department,
  departmentsByWeek,
  reservedInCeiling,
  taskTypeFor,
} from "./departments";
export type { DepartmentDefinition } from "./departments";
export { RoleRegistry, BUILTIN_ROLES } from "./roles";
export type { RoleEntry } from "./roles";
export {
  intersectGrant,
  intersectGrants,
  intersectLayers,
  grantClasses,
  toolCovers,
  rootCovers,
  hostCovers,
} from "./grants";
export { usd, usdDollars, formatUsd, micros, USD_SCALE } from "./money";

// Cards: everything the user decides goes through one of these
export { OrgCards, assertHumanDecision } from "./cards";
export type { NewOrgCard, CardResolution } from "./cards";

// Intake, charters, routing, decomposition
export {
  GoalIntake,
  SubmitGoalInput,
  MAX_GOAL_CHARS,
  CHARTER_TOOL,
  charterCardArgs,
  isDraftOnly,
  templateCharter,
} from "./intake";
export type { CharterOverrides, CharterDecisionResult } from "./intake";
export { routeGoal, scoreDepartments, ROUTING_RULES } from "./router";
export type { RoutingDecision, RoutingRule, RouteOptions, DepartmentScore } from "./router";
export {
  planTickets,
  decomposeCharter,
  inferActionClasses,
  assertPlansAcyclic,
  findCycle,
  validateContracts,
  MAX_TICKETS_PER_DEPARTMENT,
} from "./decompose";
export type { TicketPlan } from "./decompose";

// HR
export {
  HumanResources,
  rosterOf,
  defaultNeeds,
  handsWithinCeiling,
  MAX_FAILED_REVIEWS,
  PROJECT_MANAGER,
} from "./hr";
export type { FormTeamInput, FormTeamResult, RetireResult } from "./hr";

// SOP engine and the data packs provide for it
export { SopEngine, SOP_ESCALATION_TOOL, DEFAULT_STAGE_BUDGET_MICROS } from "./sop";
export type { SopEngineOptions, StepResult } from "./sop";
export { AgentStageExecutor, taskPrompt } from "./sop-executor";
export type {
  StageExecutor,
  StageRequest,
  StageExecution,
  AgentStageExecutorOptions,
} from "./sop-executor";
export { SopDefinition, SopStageSpec, SopRegistry } from "./sop-definition";
export {
  MIN_INTERVAL_MS,
  dueRuns,
  isValidSchedule,
  nextSlot,
  parseSchedule,
  slotAt,
  type DueRun,
  type Schedule,
  type ScheduleEntry,
} from "./schedule";
export {
  SOP_STAGES,
  STAGE_INSTRUCTIONS,
  VERIFY_EVIDENCE,
  StageReport,
  parseStageReport,
  stageGates,
  missingEvidence,
  canAdvance,
  nextStage,
  retryStage,
  pickStageEmployee,
} from "./sop-stages";
export type { EvidenceKind } from "./sop-stages";

// Tokens, budgets, conflicts, vetoes, sign-off
export { buildTokenRequest, DEFAULT_TOKEN_TTL_SECONDS, MAX_TOKEN_TTL_SECONDS } from "./tokens";
export type { BuildTokenInput } from "./tokens";
export {
  BudgetManager,
  MOVE_LIMIT_BPS,
  MONTHLY_NET_LIMIT_BPS,
  BUDGET_MOVE_TOOL,
  BUDGET_INCREASE_TOOL,
  periodOf,
  envelopeId,
} from "./budget";
export type { BudgetScope, MoveInput, MoveResult, SpendCheck } from "./budget";
export {
  ConflictResolver,
  CONFLICT_TOOL,
  DEFAULT_AGING_INTERVAL_MS,
  describeRank,
} from "./conflicts";
export type { RankedCharter, Ordering } from "./conflicts";
export { VetoDesk, VETO_OVERRIDE_TOOL } from "./veto";
export { SignOff, SIGNOFF_TOOL, signoffBundle, signoffProblems } from "./signoff";
