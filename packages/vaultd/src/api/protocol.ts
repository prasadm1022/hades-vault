/**
 * Wire protocol of vaultd, version v1. Shared by the server and both clients, so it imports
 * nothing that holds key material (no tokens, receipts or step-up code).
 *
 * Transport: HTTP/1.1 with JSON bodies over a Unix domain socket (loopback TCP with a bearer
 * secret where sockets are unavailable). Every call is `POST /v1/<route>` (console routes:
 * `POST /v1/console/<route>`) with `{...params}` and answers `{ok: true, result}` or
 * `{ok: false, error: {code, message}}`. Error messages are written by vaultd and are safe to
 * show; anything else becomes the fixed message "internal error".
 */
import {
  ApprovalCard,
  AuditEntry,
  CapabilityClaims,
  EgressResponse,
  Grant,
  ToolOutcome,
} from "@hades/schemas";
import { z } from "zod";
import {
  ApprovalError,
  EgressError,
  GrantError,
  KillSwitchError,
  QuarantineError,
  ReceiptError,
  StepUpError,
  TokenError,
  VaultdError,
} from "../errors";

export const API_VERSION = "v1";

/** Largest request body the server reads. Egress bodies are capped lower by the broker. */
export const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
/** Largest response the clients read (an egress response is capped at 5 MiB by the broker). */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Longest one `approvals/wait` call holds a connection; clients loop. */
export const DEFAULT_MAX_WAIT_MS = 25_000;

/** Routes the runtime-facing listener serves. None of them can decide, redeem or reset. */
export const RUNTIME_ROUTES = [
  "audit/append",
  "approvals/request",
  "approvals/get",
  "approvals/list",
  "approvals/wait",
  "tokens/issue",
  "tokens/revoke",
  "tokens/kill-all",
  "gateway/invoke",
  "gateway/authorize",
  "gateway/report",
  "egress/fetch",
] as const;
export type RuntimeRoute = (typeof RUNTIME_ROUTES)[number];

/**
 * Runtime-listener routes that mint or revoke authority. They need the issuer credential (the
 * `x-hades-issuer` header) on top of whatever reaches the listener, so code that holds only the
 * run endpoint (see `runOnlyEndpoint`) can authorize, invoke and report but cannot issue a token,
 * revoke one or engage the kill switch. The CLI or orchestrator holds both.
 */
export const ISSUER_ROUTES = ["tokens/issue", "tokens/revoke", "tokens/kill-all"] as const;
export const ISSUER_HEADER = "x-hades-issuer";
export const isIssuerRoute = (route: string): boolean =>
  (ISSUER_ROUTES as readonly string[]).includes(route);

/** Routes the console-facing listener serves (a separate socket, a separate secret). */
export const CONSOLE_ROUTES = [
  "approvals/get",
  "approvals/list",
  "approvals/wait",
  "approvals/digest",
  "approvals/decide",
  "taint/clear",
  "kill/state",
  "kill/all",
  "kill/reset",
] as const;
export type ConsoleRoute = (typeof CONSOLE_ROUTES)[number];

export type Audience = "runtime" | "console";

export const routePath = (audience: Audience, route: string): string =>
  audience === "console" ? `/${API_VERSION}/console/${route}` : `/${API_VERSION}/${route}`;

/** Where a listener is, as the client needs it. */
export type Endpoint =
  /** `issuerSecret` is on the runtime endpoint only: whoever holds it can issue tokens. */
  | { kind: "unix"; path: string; issuerSecret?: string }
  /** Loopback only. The secret is sent as `Authorization: Bearer <secret>` on every request. */
  | { kind: "tcp"; host: string; port: number; secret: string; issuerSecret?: string };

/** The same endpoint without the issuer credential: what the agent loop and its tools get. */
export const runOnlyEndpoint = (e: Endpoint): Endpoint =>
  e.kind === "unix"
    ? { kind: "unix", path: e.path }
    : { kind: "tcp", host: e.host, port: e.port, secret: e.secret };

export interface WireError {
  code: string;
  message: string;
}

/** An API-level failure that is not a domain refusal (bad request, unreachable, too large). */
export class ApiError extends VaultdError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = "ApiError";
  }
}

const DOMAIN_ERRORS: Record<string, new (reason: string) => VaultdError> = {
  token: TokenError,
  grant: GrantError,
  approval: ApprovalError,
  receipt: ReceiptError,
  "step-up": StepUpError,
  killed: KillSwitchError,
  egress: EgressError,
  quarantine: QuarantineError,
};

/** Rebuilds the error class on the client, so `instanceof` and `.code` work as in-process. */
export function errorFromWire(e: WireError): VaultdError {
  const C = DOMAIN_ERRORS[e.code];
  return C ? new C(e.message) : new ApiError(e.code, e.message);
}

/** HTTP status for an error code. The body, not the status, is what clients act on. */
export function statusForCode(code: string): number {
  switch (code) {
    case "bad-request":
      return 400;
    case "unauthorized":
    case "token":
      return 401;
    case "step-up":
      return 403;
    case "not-found":
      return 404;
    case "method-not-allowed":
      return 405;
    case "timeout":
      return 408;
    case "too-large":
      return 413;
    case "unsupported-media-type":
      return 415;
    case "killed":
      return 423;
    case "internal":
      return 500;
    case "unavailable":
      return 503;
    default:
      return 422;
  }
}

// ----------------------------------------------------------------- result schemas
// The clients validate what vaultd sends back as well: a reply is data, not a type assertion.

export const WireErrorSchema = z.object({
  code: z.string().max(64),
  message: z.string().max(1000),
});

export const AuthDecisionSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("allow"),
    constraints: Grant.shape.constraints,
    receiptId: z.string().optional(),
  }),
  z.object({ status: z.literal("deny"), reason: z.string() }),
  z.object({ status: z.literal("needs-approval"), cardId: z.string(), reason: z.string() }),
]);

export const IssueResultSchema = z.object({ token: z.string(), claims: CapabilityClaims });

export const KillStateSchema = z.object({
  epoch: z.int().nonnegative(),
  killed: z.boolean(),
  reason: z.string().optional(),
  at: z.string().optional(),
});

export const DigestSchema = z.object({
  generatedAt: z.string(),
  pending: z.array(
    ApprovalCard.pick({
      id: true,
      kind: true,
      title: true,
      expiresAt: true,
      actionClass: true,
    }),
  ),
  expiringWithin24h: z.int().nonnegative(),
  weekly: z.object({
    count: z.int().nonnegative(),
    target: z.int().nonnegative(),
    overTarget: z.boolean(),
  }),
  text: z.string(),
});

export const NullableCard = ApprovalCard.nullable();
export { ApprovalCard, AuditEntry, EgressResponse, ToolOutcome };
