/**
 * Ports are the seams between packages. A package depends on the interface, never on another
 * package's implementation; the CLI wires real implementations together and tests use fakes.
 */
import type { Id, Taint } from "./common.js";
import type { ModelTier } from "./org.js";
import type {
  ProviderRequest,
  ProviderResponse,
  ToolCall,
  ToolOutcome,
  ToolSpec,
  Usage,
} from "./runtime.js";
import type {
  ApprovalCard,
  AuditEntry,
  CapabilityClaims,
  EgressRequest,
  EgressResponse,
  Grant,
  NewApprovalCard,
  Receipt,
  RunBudget,
} from "./vault.js";

export interface ClockPort {
  now(): Date;
}

export interface IdPort {
  next(prefix: string): string;
}

/** Append-only, hash-chained log. Implemented by the vault. */
export interface AuditPort {
  append(entry: {
    actor: string;
    action: string;
    subject?: string;
    data?: Record<string, unknown>;
  }): Promise<AuditEntry>;
}

/** Human approvals. Implemented by vaultd; decided only through the console with a presence check. */
export interface ApprovalPort {
  request(card: NewApprovalCard): Promise<ApprovalCard>;
  get(id: string): Promise<ApprovalCard | undefined>;
  list(filter?: { status?: ApprovalCard["status"] }): Promise<ApprovalCard[]>;
  /** Resolves when the card is decided or expires (expired resolves as status "expired"). */
  wait(id: string, opts?: { signal?: AbortSignal }): Promise<ApprovalCard>;
  /** Gateway-side: mints a single-use receipt for an approved card, bound to the exact tool and args. */
  redeem(cardId: string, tool: string, args: unknown): Promise<Receipt>;
}

export interface TokenRequest {
  /** The run the token is for. */
  runId: Id;
  employeeId: Id;
  ticketId?: Id;
  /**
   * Grant layers to intersect: employee hands, skill request, team, ticket, department ceiling.
   * The result can only be narrower than every layer.
   */
  layers: Grant[][];
  budget?: RunBudget;
  taint: Taint;
  ttlSeconds: number;
}

export interface TokenIssuerPort {
  issue(req: TokenRequest): Promise<{ token: string; claims: CapabilityClaims }>;
  revoke(jti: string): Promise<void>;
  /** The kill switch: revoke every outstanding token and refuse new ones until reset by the user. */
  killAll(reason: string): Promise<void>;
}

/** Result of a policy check for a tool the runtime executes itself (fs, git, exec). */
export type AuthDecision =
  | {
      status: "allow";
      /** Effective constraints (roots, hosts, caps) the runtime must enforce while executing. */
      constraints: Grant["constraints"];
      /** Set when a receipt was consumed for an external write; recorded in the audit log. */
      receiptId?: string;
    }
  | { status: "deny"; reason: string }
  | { status: "needs-approval"; cardId: string; reason: string };

/**
 * Policy decision point and executor for vault-side tools. Implemented by vaultd.
 * Receipts are minted, checked and consumed inside the gateway; callers only ever name an approved card.
 */
export interface GatewayPort {
  /** Execute a vault-side tool (for example `net.fetch`) after policy checks. */
  invoke(call: ToolCall, token: string): Promise<ToolOutcome>;
  /** Policy check for a tool the runtime executes itself. Audited. Consumes the receipt for external writes. */
  authorize(call: ToolCall, token: string): Promise<AuthDecision>;
  /** Report how a locally executed tool went, for audit and taint tracking. */
  report(
    call: ToolCall,
    token: string,
    result: { ok: boolean; summary: string; taint?: Taint },
  ): Promise<void>;
}

/** Outbound HTTP through the vault, with credentials injected at the last hop. */
export interface EgressPort {
  fetch(req: EgressRequest, token: string): Promise<EgressResponse>;
}

export interface RunInput {
  runId: Id;
  employeeId: Id;
  ticketId?: Id;
  taskType: string;
  system: string;
  task: string;
  tools: ToolSpec[];
  tier?: ModelTier;
  token: string;
  budget?: RunBudget;
  taint?: Taint;
  signal?: AbortSignal;
}

export interface RunResult {
  runId: Id;
  outcome: "success" | "failure" | "aborted" | "needs-approval" | "budget-exceeded";
  finalText: string;
  usage: Usage;
  costUsdMicros: number;
  turns: number;
  taint: Taint;
  /** Set when the run stopped on an approval card. */
  pendingCardId?: string;
}

/** The agent loop. Implemented by @hades/runtime; org and learning call it through this port. */
export interface AgentRunnerPort {
  run(input: RunInput): Promise<RunResult>;
}

/** Single model call routed by tier, for planners, judges and distillers. */
export interface ModelPort {
  complete(
    req: ProviderRequest,
    ctx: { employeeId?: Id; ticketId?: Id; tier?: ModelTier; purpose: string },
  ): Promise<ProviderResponse>;
}
