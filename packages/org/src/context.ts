import type {
  AgentRunnerPort,
  ApprovalPort,
  AuditPort,
  ClockPort,
  Id,
  IdPort,
  ModelPort,
  TokenIssuerPort,
} from "@hades/schemas";
import type { Decision } from "./model";
import type { OrgStore } from "./store/types";

/** A retro lesson on its way to the learning plane (which assigns the trace and reviews it). */
export interface LessonCandidate {
  ticketId: Id;
  charterId: Id;
  employeeId: Id;
  taskType: string;
  text: string;
  runId?: Id;
  at: string;
}

/** Where retro lessons go. Implemented by @hades/learning; tests use an array. */
export interface LessonSink {
  queue(lesson: LessonCandidate): Promise<void>;
}

/** Everything the org core needs from outside, as ports. The CLI wires real implementations. */
export interface OrgDeps {
  store: OrgStore;
  clock: ClockPort;
  ids: IdPort;
  approvals: ApprovalPort;
  audit: AuditPort;
  /** Optional planner/judge model. Without one, deterministic templates are used. */
  model?: ModelPort;
  /** Model name passed to ModelPort requests (the port routes by tier). */
  modelName?: string;
  runner?: AgentRunnerPort;
  tokens?: TokenIssuerPort;
  lessons?: LessonSink;
  /** Card lifetime; cards expire to deny. Default 3 days. */
  cardTtlSeconds?: number;
}

export const DEFAULT_CARD_TTL_SECONDS = 3 * 24 * 3600;

export const nowIso = (deps: Pick<OrgDeps, "clock">): string => deps.clock.now().toISOString();

export const logDecision = (
  deps: Pick<OrgDeps, "store" | "clock" | "ids">,
  d: Omit<Decision, "id" | "at">,
): Decision =>
  deps.store.decisions.put({ ...d, id: deps.ids.next("dec"), at: nowIso(deps) });

export const audit = (
  deps: Pick<OrgDeps, "audit">,
  action: string,
  subject: string,
  data: Record<string, unknown> = {},
): Promise<unknown> => deps.audit.append({ actor: "org", action, subject, data });
