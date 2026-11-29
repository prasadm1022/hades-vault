import { z } from "zod";
import { ActionClass, Id, IsoTimestamp, Sha256Hex, Taint } from "./common.js";

/** One key per domain; compromise of one domain key does not expose the others. */
export const Domain = z.enum(["secrets", "memory", "knowledge", "business", "artifacts", "audit"]);
export type Domain = z.infer<typeof Domain>;

/** Agents hold handles, never values. vaultd injects the real value at the last network hop. */
export const SecretHandle = z
  .string()
  .regex(/^hv-secret:\/\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/);
export type SecretHandle = z.infer<typeof SecretHandle>;

/**
 * Permission to use tools. The effective grant of a run is the intersection of
 * user grant, skill request, seat authority, department ceiling and run budget.
 * Intersection can only narrow.
 */
export const Grant = z.object({
  /** Tool name or glob, e.g. "fs.read", "git.*", "*". */
  tool: z.string().min(1),
  /** Action classes this grant allows for the tool. */
  classes: z.array(ActionClass).min(1),
  constraints: z
    .object({
      /** Filesystem roots the tool may touch. */
      roots: z.array(z.string()).optional(),
      /** Network hosts the tool may reach. */
      hosts: z.array(z.string()).optional(),
      maxCallsPerRun: z.int().positive().optional(),
    })
    .default({}),
});
export type Grant = z.infer<typeof Grant>;

export const RunBudget = z.object({
  /** Cap on model spend for the run, in USD micro-dollars. */
  maxCostUsdMicros: z.int().nonnegative().optional(),
  maxToolCalls: z.int().positive().optional(),
  maxTurns: z.int().positive().optional(),
});
export type RunBudget = z.infer<typeof RunBudget>;

/** Claims inside an expiring capability token. */
export const CapabilityClaims = z.object({
  jti: Id,
  /** The run this token belongs to. */
  sub: Id,
  employeeId: Id,
  ticketId: Id.optional(),
  grants: z.array(Grant),
  budget: RunBudget.default({}),
  taint: Taint,
  iat: IsoTimestamp,
  exp: IsoTimestamp,
  kid: z.string(),
});
export type CapabilityClaims = z.infer<typeof CapabilityClaims>;

export const ApprovalKind = z.enum([
  "charter",
  "reserved-action",
  "signoff",
  "skill-promotion",
  "budget",
  "new-department",
  "veto-override",
  "credential",
  "other",
]);
export type ApprovalKind = z.infer<typeof ApprovalKind>;

export const ApprovalStatus = z.enum(["pending", "approved", "denied", "expired", "consumed"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;

/**
 * What the human sees. `summary` and `facts` are restated by the vault from its own data,
 * never copied from model text, so a hijacked agent cannot dress up a bad request.
 */
export const ApprovalCard = z.object({
  id: Id,
  kind: ApprovalKind,
  actionClass: ActionClass.optional(),
  title: z.string(),
  summary: z.string(),
  facts: z.record(z.string(), z.string()).default({}),
  tool: z.string().optional(),
  /** Binds any receipt to the exact tool and arguments (see hashArgs). */
  argsHash: Sha256Hex.optional(),
  requestedBy: Id,
  ticketId: Id.optional(),
  requires: z.object({ stepUp: z.boolean(), secondApprover: z.boolean() }),
  status: ApprovalStatus,
  createdAt: IsoTimestamp,
  /** Cards expire to "deny". */
  expiresAt: IsoTimestamp,
  decidedBy: z.string().optional(),
  decidedAt: IsoTimestamp.optional(),
});
export type ApprovalCard = z.infer<typeof ApprovalCard>;

export const NewApprovalCard = ApprovalCard.omit({
  id: true,
  status: true,
  createdAt: true,
  decidedBy: true,
  decidedAt: true,
});
export type NewApprovalCard = z.infer<typeof NewApprovalCard>;

/** Single use, bound to a hash of the exact tool and arguments. */
export const Receipt = z.object({
  id: Id,
  cardId: Id.optional(),
  tool: z.string(),
  argsHash: Sha256Hex,
  actionClass: ActionClass,
  issuedAt: IsoTimestamp,
  expiresAt: IsoTimestamp,
  usedAt: IsoTimestamp.optional(),
  signature: z.string(),
});
export type Receipt = z.infer<typeof Receipt>;

export const AuditEntry = z.object({
  seq: z.int().nonnegative(),
  ts: IsoTimestamp,
  actor: z.string(),
  action: z.string(),
  subject: z.string().optional(),
  data: z.record(z.string(), z.unknown()),
  /** Hash of the previous entry; 64 zeros for the first. */
  prevHash: Sha256Hex,
  hash: Sha256Hex,
});
export type AuditEntry = z.infer<typeof AuditEntry>;

export const GENESIS_HASH = "0".repeat(64);

/** A request the runtime asks vaultd to make on its behalf; credentials are injected by handle. */
export const EgressRequest = z.object({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]),
  url: z.url(),
  headers: z.record(z.string(), z.string()).default({}),
  body: z.string().optional(),
  /** Which stored secret to attach, and how. */
  auth: z
    .object({
      handle: SecretHandle,
      scheme: z.enum(["bearer", "header", "basic"]),
      header: z.string().optional(),
    })
    .optional(),
  timeoutMs: z.int().positive().max(300_000).default(60_000),
});
export type EgressRequest = z.infer<typeof EgressRequest>;

export const EgressResponse = z.object({
  status: z.int(),
  headers: z.record(z.string(), z.string()),
  body: z.string(),
  /** Untrusted by definition: anything fetched from outside is tainted. */
  taint: Taint,
});
export type EgressResponse = z.infer<typeof EgressResponse>;
