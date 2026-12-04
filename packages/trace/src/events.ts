/**
 * The wire contract of the animated console (`hades-vault-dashboard/src/data/contract.ts`).
 *
 * This file does not define a UI or a schema of our own: it is the vocabulary a source must speak
 * to be rendered. It is kept here so the runtime can be checked against it without importing the
 * dashboard, and so a change on either side is a visible, reviewable edit rather than stringly
 * typed payloads scattered through the server.
 *
 * Every event carries `id` (a unique string), `ts` (epoch milliseconds on the company clock),
 * `source: "vault"` and `t` (the type name). The console's world clock only moves forward when an
 * event's `ts` moves it forward, so the bus makes `ts` strictly increasing.
 */

export type Id = string;

/* ------------------------------------------------------------------ *
 * Org
 * ------------------------------------------------------------------ */

export type DeptStatus = "live" | "staffing" | "gated" | "planned";

export interface Department {
  id: Id;
  name: string;
  short: string;
  wave: 1 | 2 | 3;
  status: DeptStatus;
  charter: string;
  /** world-space room plate on the office floor */
  x: number;
  y: number;
  w: number;
  h: number;
  hue: number;
  headSeatId?: Id;
}

export type SeatStatus =
  "offline" | "idle" | "working" | "reviewing" | "awaiting_approval" | "blocked";

export type Tier = "G0" | "G1" | "G2" | "G3";
export type BrainKind = "teacher" | "specialist" | "own";

/** Where a seat is when it is not at its desk. */
export type Away = "quiet_room" | "coffee" | "walk" | "leave";

export interface Affect {
  /** -1 miserable … +1 elated */
  mood: number;
  /** 0 composed … 1 panicking */
  stress: number;
  /** 0 spent … 1 fresh */
  energy: number;
  /** 0 scattered … 1 locked in */
  focus: number;
  /** 0 patient … 1 furious */
  anger: number;
  /** 0 disengaged … 1 committed */
  morale: number;
}

/** The five channels an agent perceives its working conditions through. */
export interface SenseLoad {
  sight: number;
  hearing: number;
  touch: number;
  interoception: number;
  social: number;
}

export type PolicyKey = "supportAt" | "breakEvery" | "leaveAt" | "recoveryShare";

export interface PolicyState {
  supportAt: number;
  breakEvery: number;
  leaveAt: number;
  recoveryShare: number;
  updatedAt: number;
  changes: number;
  confidence: number;
}

export interface Seat {
  id: Id;
  codename: string;
  roleId: string;
  roleLabel: string;
  deptId: Id;
  avatarSeed: number;
  tier: Tier;
  brain: BrainKind;
  status: SeatStatus;
  currentTicketId?: Id;
  activity?: string;
  since: number;
  runs: number;
  passRate: number;
  costPerRun: number;
  violations: number;
  skills: string[];
  standing: boolean;
  /** may be omitted at boot; the console starts the seat calm */
  affect?: Affect;
  /** may be omitted at boot; the console starts the seat calm */
  sense?: SenseLoad;
  away?: Away;
}

/* ------------------------------------------------------------------ *
 * Work
 * ------------------------------------------------------------------ */

export type GoalState = "draft" | "active" | "at_risk" | "awaiting_signoff" | "done";

export interface Goal {
  id: Id;
  title: string;
  charter: string;
  priority: 0 | 1 | 2 | 3;
  state: GoalState;
  progress: number;
  budgetUsd: number;
  spentUsd: number;
  deadline: number;
  leadDeptId: Id;
}

export type TicketState =
  | "draft"
  | "ready"
  | "in_progress"
  | "in_review"
  | "blocked"
  | "awaiting_approval"
  | "done"
  | "rework"
  | "escalated"
  | "cancelled";

export type TicketKind =
  "epic" | "task" | "review" | "contract" | "staffing" | "escalation" | "retro";

export interface Ticket {
  id: Id;
  projectId: Id;
  deptId: Id;
  kind: TicketKind;
  title: string;
  state: TicketState;
  assignee?: Id;
  reviewer?: Id;
  priority: 0 | 1 | 2 | 3;
  attempt: number;
  evidence: boolean;
  costUsd: number;
  createdAt: number;
  updatedAt: number;
}

export interface Project {
  id: Id;
  goalId: Id;
  deptId: Id;
  title: string;
  state: GoalState;
  progress: number;
  hue: number;
  ticketIds: Id[];
}

/* ------------------------------------------------------------------ *
 * Money
 * ------------------------------------------------------------------ */

export type MoneyDim = "llm_usd" | "compute_usd" | "external_usd" | "seat_hours";

export interface Envelope {
  id: Id;
  scope: "company" | "department" | "goal" | "team";
  name: string;
  deptId?: Id;
  llmUsd: number;
  computeUsd: number;
  externalUsd: number;
  seatHours: number;
  capLlmUsd: number;
  capComputeUsd: number;
  capExternalUsd: number;
  capSeatHours: number;
}

export type ReservedClass = "money" | "deploy" | "credential" | "publish" | "trade" | "destructive";

export type ApprovalKind = ReservedClass | "policy";

export interface Approval {
  id: Id;
  kind: ApprovalKind;
  subject: string;
  detail: string;
  usd?: number;
  risk: "low" | "medium" | "high";
  createdAt: number;
  expiresAt: number;
  state: "pending" | "approved" | "denied" | "expired";
  seatId: Id;
  deptId: Id;
  critical?: boolean;
  decidedBy?: string;
  decision?: string;
  restatedFrom: string;
}

/* ------------------------------------------------------------------ *
 * Traces
 * ------------------------------------------------------------------ */

export interface Run {
  id: Id;
  seatId: Id;
  deptId: Id;
  ticketId: Id;
  ts: number;
  model: string;
  teacher: boolean;
  tier: Tier;
  usd: number;
  tokensIn: number;
  tokensOut: number;
  ms: number;
  outcome: "ok" | "fail" | "rework";
  summary: string;
  tool: string;
}

export interface AuditEvent {
  seq: number;
  ts: number;
  actor: string;
  action: string;
  hashPrev: string;
  hash: string;
}

export interface TaskType {
  id: Id;
  label: string;
  deptId: Id;
  level: 0 | 1 | 2 | 3;
  shadowRuns: number;
  heldOutPass: number;
  assistedRuns: number;
  costPerRun: number;
  teacherShare: number;
  trend: number[];
}

export interface DailyPoint {
  day: string;
  usd: number;
  runs: number;
  teacherRuns: number;
  ticketsDone: number;
}

/* ------------------------------------------------------------------ *
 * Events
 * ------------------------------------------------------------------ */

export type EventSource = "sim" | "vault" | "claude-code" | "qoder";

export interface Base {
  id: Id;
  ts: number;
  source: EventSource;
}

export interface CompanyBoot extends Base {
  t: "company.boot";
  departments: Department[];
  seats: Seat[];
  goals: Goal[];
  projects: Project[];
  tickets: Ticket[];
  envelopes: Envelope[];
  taskTypes: TaskType[];
  daily: DailyPoint[];
  policy?: PolicyState;
}

export interface SeatStatusEvent extends Base {
  t: "seat.status";
  seatId: Id;
  status: SeatStatus;
  activity?: string;
}

export interface TicketCreated extends Base {
  t: "ticket.created";
  ticket: Ticket;
}

export interface TicketStateEvent extends Base {
  t: "ticket.state";
  ticketId: Id;
  state: TicketState;
  attempt?: number;
  evidence?: boolean;
  note?: string;
}

export interface TicketAssign extends Base {
  t: "ticket.assign";
  ticketId: Id;
  seatId: Id;
  reviewerId?: Id;
}

export interface TurnStart extends Base {
  t: "turn.start";
  seatId: Id;
  ticketId: Id;
  activity: string;
}

export interface TurnStep extends Base {
  t: "turn.step";
  seatId: Id;
  ticketId: Id;
  text: string;
  icon: string;
}

export interface ToolUse extends Base {
  t: "tool.use";
  seatId: Id;
  ticketId: Id;
  tool: string;
  target: string;
  reserved?: ReservedClass;
}

export interface RunCompleted extends Base {
  t: "run.completed";
  run: Run;
}

export interface Handoff extends Base {
  t: "handoff";
  fromSeatId: Id;
  toSeatId: Id;
  ticketId: Id;
  kind: "review" | "contract";
}

export interface EnvelopeSpend extends Base {
  t: "envelope.spend";
  deptId: Id;
  dim: MoneyDim;
  amount: number;
}

export interface ApprovalCreated extends Base {
  t: "approval.created";
  approval: Approval;
}

export interface ApprovalResolved extends Base {
  t: "approval.resolved";
  approvalId: Id;
  state: "approved" | "denied" | "expired";
  by: string;
  note?: string;
}

export interface GoalProgress extends Base {
  t: "goal.progress";
  goalId: Id;
  progress: number;
  state: GoalState;
  spentUsd: number;
  by?: string;
  note?: string;
}

export interface FxEvent extends Base {
  t: "fx";
  kind: "packet" | "spark" | "celebrate" | "alert";
  x: number;
  y: number;
  tx?: number;
  ty?: number;
  hue?: number;
}

export interface SeatAffectEvent extends Base {
  t: "seat.affect";
  seatId: Id;
  delta?: Partial<Affect>;
  set?: Partial<Affect>;
  sense?: Partial<SenseLoad>;
  away?: Away | null;
  reason?: string;
  kind?: "spike" | "relief" | "support" | "burnout" | "celebrate";
}

export interface SupportGiven extends Base {
  t: "support";
  fromSeatId: Id;
  toSeatId: Id;
  kind: "cover" | "review" | "coach" | "break";
  note?: string;
}

export interface RitualEvent extends Base {
  t: "ritual";
  kind: "delivery" | "milestone" | "welcome" | "retro";
  deptId: Id;
  seatIds: Id[];
  title: string;
  detail: string;
  party: boolean;
  costUsd: number;
}

export interface LeaveEvent extends Base {
  t: "leave";
  seatId: Id;
  state: "requested" | "granted" | "declined" | "started" | "ended";
  hours: number;
  reason: string;
  by?: string;
}

export interface PolicyEvent extends Base {
  t: "policy";
  key: PolicyKey;
  from: number;
  to: number;
  reason: string;
  confidence: number;
}

export interface HostMetricsEvent extends Base {
  t: "host.metrics";
  reachable: boolean;
  observedAt?: number;
  cpu?: number;
  cores?: number[];
  memUsed?: number;
  memTotal?: number;
  gpu?: { name: string; util: number; memUsed: number; memTotal: number } | null;
  disk?: { used: number; total: number } | null;
  netRx?: number;
  netTx?: number;
  loadAvg?: [number, number, number];
  uptime?: number;
  selfRss?: number;
  hostname?: string;
  platform?: string;
}

export type TraceEvent =
  | CompanyBoot
  | SeatStatusEvent
  | TicketCreated
  | TicketStateEvent
  | TicketAssign
  | TurnStart
  | TurnStep
  | ToolUse
  | RunCompleted
  | Handoff
  | EnvelopeSpend
  | ApprovalCreated
  | ApprovalResolved
  | GoalProgress
  | SeatAffectEvent
  | SupportGiven
  | RitualEvent
  | LeaveEvent
  | PolicyEvent
  | HostMetricsEvent
  | FxEvent;

/** What a producer hands the bus: the payload plus its type; the bus adds id, ts and source. */
export type TraceEventInput = { t: TraceEvent["t"] } & Record<string, unknown>;

/** The snapshot payload without the envelope fields, for producers that want to be explicit. */
export type BootPayload = Omit<CompanyBoot, "id" | "ts" | "source" | "t">;

export const EVENT_TYPES: ReadonlySet<string> = new Set<TraceEvent["t"]>([
  "company.boot",
  "seat.status",
  "ticket.created",
  "ticket.state",
  "ticket.assign",
  "turn.start",
  "turn.step",
  "tool.use",
  "run.completed",
  "handoff",
  "envelope.spend",
  "approval.created",
  "approval.resolved",
  "goal.progress",
  "seat.affect",
  "support",
  "ritual",
  "leave",
  "policy",
  "host.metrics",
  "fx",
]);

export const isTraceEvent = (v: unknown): v is TraceEvent =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as { t?: unknown }).t === "string" &&
  EVENT_TYPES.has((v as { t: string }).t);
