import { CLEAN_TAINT, mergeTaint, type Taint } from "@hades/schemas";
import { ConnectorError } from "./errors";
import { throwIfAborted } from "./deps";
import {
  manifestProblems,
  type CallContext,
  type Connector,
  type ConnectorManifest,
  type ConnectorResult,
} from "./types";

/** 8 to 128 characters that are safe in a header and in a log line. */
const KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
export const isValidIdempotencyKey = (k: unknown): k is string =>
  typeof k === "string" && KEY_RE.test(k);

/** Names of the fields that failed, never their values. */
function issuePaths(error: { issues: readonly { path: PropertyKey[] }[] }): string {
  const paths = error.issues.slice(0, 5).map((i) => i.path.map(String).join(".") || "(input)");
  return [...new Set(paths)].join(", ");
}

/**
 * The part of every connector that is the same: look up the operation, validate its input, demand
 * an idempotency key for a write, check the output against the declared schema, and taint the
 * result. A subclass only says how to perform an operation on its backend.
 */
export abstract class BaseConnector implements Connector {
  constructor(readonly manifest: ConnectorManifest) {
    const problems = manifestProblems(manifest);
    if (problems.length > 0) throw new ConnectorError("invalid-config", {}, problems.join("; "));
  }

  /** Do one operation. `input` has passed the operation's schema; the result is checked again. */
  protected abstract perform(
    operation: string,
    input: unknown,
    ctx: CallContext,
  ): Promise<{ data: unknown; taint?: Taint }>;

  async call(operation: string, input: unknown, ctx: CallContext): Promise<ConnectorResult> {
    const def = Object.hasOwn(this.manifest.operations, operation)
      ? this.manifest.operations[operation]
      : undefined;
    if (!def) throw new ConnectorError("unknown-operation");
    throwIfAborted(ctx.signal);
    // The key is checked first and for every write, so a call without one does nothing at all.
    if (def.kind === "write" && !isValidIdempotencyKey(ctx.idempotencyKey))
      throw new ConnectorError("idempotency-key-required");
    const parsed = def.input.safeParse(input);
    if (!parsed.success) throw new ConnectorError("invalid-input", {}, issuePaths(parsed.error));

    const out = await this.perform(operation, parsed.data, ctx);
    const checked = def.output.safeParse(out.data);
    if (!checked.success) throw new ConnectorError("bad-response");
    return {
      data: checked.data,
      taint: mergeTaint(out.taint ?? CLEAN_TAINT, {
        tainted: true,
        sources: [`connector:${this.manifest.id}`],
      }),
    };
  }
}
