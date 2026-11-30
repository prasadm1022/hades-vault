import { z } from "zod";
import { ActionClass, SemVer, type Taint } from "@hades/schemas";
import { RetryPolicy } from "./retry";
import type { RateLimit } from "./rate-limit";

/** Classes a write may have. `read` and `write-local` are not external writes. */
export const WRITE_CLASSES: readonly ActionClass[] = [
  "write-external",
  "money",
  "trading",
  "credential",
  "cloud-resource",
  "publish",
  "irreversible",
];

export interface OperationDef<I = unknown, O = unknown> {
  /** A read must be safe to repeat and change nothing; a write needs an idempotency key. */
  kind: "read" | "write";
  /** The most dangerous thing the operation can do. vaultd's catalog is built from this. */
  actionClass: ActionClass;
  description: string;
  input: z.ZodType<I>;
  output: z.ZodType<O>;
}

export interface ConnectorManifest {
  /** `mail-send`, `http-json`: lower case, becomes the tool name prefix. */
  id: string;
  version: string;
  description: string;
  /** Hosts the connector may reach, exact names. Empty when the backend is not on the network. */
  hosts: string[];
  /** Header that carries the idempotency key to an HTTP service. */
  idempotencyHeader: string;
  rateLimit: RateLimit;
  retry: RetryPolicy;
  /** Operation name (`items.create`) to its definition. The tool name is `<id>.<operation>`. */
  operations: Record<string, OperationDef>;
}

const ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const OP_RE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;
const HOST_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const HEADER_RE = /^[A-Za-z0-9-]{1,64}$/;

/** What is wrong with a manifest, as short fixed sentences. Empty when it is fine. */
export function manifestProblems(m: ConnectorManifest): string[] {
  const p: string[] = [];
  if (!ID_RE.test(m.id)) p.push("id must be lower case letters, digits and hyphens");
  if (!SemVer.safeParse(m.version).success) p.push("version must be semver");
  if (!m.description.trim()) p.push("description is empty");
  for (const h of m.hosts)
    if (!HOST_RE.test(h))
      p.push("hosts must be bare lower case host names (no scheme, port or wildcard)");
  if (!HEADER_RE.test(m.idempotencyHeader)) p.push("idempotencyHeader is not a header name");
  if (!Number.isInteger(m.rateLimit.requests) || m.rateLimit.requests < 1 || m.rateLimit.perMs < 1)
    p.push("rateLimit needs positive requests and perMs");
  if (!RetryPolicy.safeParse(m.retry).success) p.push("retry policy is invalid");
  const ops = Object.entries(m.operations);
  if (ops.length === 0) p.push("no operations");
  for (const [name, def] of ops) {
    const tool = `${m.id}.${name}`;
    if (!OP_RE.test(name)) p.push(`operation ${name}: bad name`);
    if (tool.length > 64) p.push(`operation ${name}: tool name is longer than 64 characters`);
    if (!def.description.trim()) p.push(`operation ${name}: no description`);
    if (!ActionClass.safeParse(def.actionClass).success) p.push(`operation ${name}: unknown class`);
    else if (def.kind === "read" && def.actionClass !== "read")
      p.push(`operation ${name}: a read must have class read`);
    else if (def.kind === "write" && !WRITE_CLASSES.includes(def.actionClass))
      p.push(`operation ${name}: a write cannot have class ${def.actionClass}`);
  }
  return p;
}

export interface CallContext {
  /** The run's capability token, passed to the egress port. Not a secret value of any service. */
  token: string;
  /** Required for every write. Replays of the same logical call must reuse it. */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface ConnectorResult<T = unknown> {
  data: T;
  /** Everything a connector returns came from outside the trust boundary, so it is tainted. */
  taint: Taint;
}

export interface Connector {
  readonly manifest: ConnectorManifest;
  call(operation: string, input: unknown, ctx: CallContext): Promise<ConnectorResult>;
}

/** The shape every listing operation takes and returns. */
export const ListInput = z.object({
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.int().min(1).max(100).optional(),
});
export const listOutput = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), next: z.string().min(1).max(2048).optional() });
