/**
 * What the console needs from outside. Everything is a structural interface, so this package
 * imports no other implementation: vaultd's `ConsoleApi` and `ConsoleClient` satisfy
 * `ConsoleBackend` as they are (a test pins that), and the CLI supplies the org-backed parts.
 */
import type { ApprovalCard } from "@hades/schemas";

export type { ApprovalCard };

/** Deciding, listing and the kill switch: the console-facing surface of vaultd. */
export interface ConsoleBackend {
  list(filter?: { status?: ApprovalCard["status"] }): Promise<ApprovalCard[]>;
  get(id: string): Promise<ApprovalCard | undefined>;
  /** Every approval carries a presence proof (`stepUp`); denials need none. */
  decide(
    cardId: string,
    input: { decision: "approve" | "deny"; by: string; stepUp?: unknown },
  ): Promise<ApprovalCard>;
  digest(): Promise<ConsoleDigest>;
  killState(): Promise<{ epoch: number; killed: boolean; reason?: string; at?: string }>;
  killAll(reason: string): Promise<void>;
  resetKill(by: string, stepUp: unknown): Promise<void>;
}

export interface ConsoleDigest {
  expiringWithin24h: number;
  weekly: { count: number; target: number; overTarget: boolean };
  text: string;
}

/** Money is formatted by whoever owns it (org); the console only shows the strings. */
export interface BudgetView {
  period: string;
  rows: { scope: string; allocated: string; spent: string; remaining: string }[];
}

export interface ConsoleLimits {
  /** A session with no request for this long is dropped. Default 15 minutes. */
  sessionIdleMs?: number;
  /** A session never lives longer than this. Default 8 hours. */
  sessionMaxMs?: number;
  /** How long a launch key can be redeemed. Default 10 minutes. */
  launchKeyTtlMs?: number;
  /** Wrong presence proofs allowed per session before it is dropped. Default 5. */
  maxFailedStepUps?: number;
  /** Largest form body. Default 8 KiB. */
  maxBodyBytes?: number;
}

export interface ConsoleDeps {
  backend: ConsoleBackend;
  /**
   * Host header values the console answers to (`127.0.0.1:7421`, `localhost:7421`). Anything else
   * is refused, which is what stops DNS rebinding from reaching a loopback port. A function lets
   * the caller fill it in once the port is known.
   */
  allowedHosts: readonly string[] | (() => readonly string[]);
  /**
   * Who may be named as the approver. A closed list, not free text: vaultd rate limits presence
   * checks per name, so an open field would let a guesser start a fresh count with every request.
   * Default `["ceo"]`.
   */
  approvers?: readonly string[];
  clock?: { now(): Date };
  /**
   * Called after a card is decided, so the company can act on it (org's `applyDecision`). Returns
   * a one-line note for the page. Errors become a generic note: the decision itself already stands.
   */
  afterDecision?: (card: ApprovalCard) => Promise<string | undefined>;
  /** Envelopes for the budget page. Without it the page says it is not connected. */
  budgets?: () => Promise<BudgetView>;
  /** Applied to every error message before it reaches a page. */
  redact?: (s: string) => string;
  limits?: ConsoleLimits;
  /** Random bytes for launch keys, session ids and CSRF tokens. Tests may fix it. */
  random?: (bytes: number) => Buffer;
}
