import { z } from "zod";
import {
  type Grant,
  type Taint,
  type ToolCall,
  ToolSpec as ToolSpecSchema,
  type ToolSpec,
} from "@hades/schemas";
import type { ContextArchive } from "../compaction";

/** What a locally executed tool gets besides its arguments. */
export interface ToolContext {
  runId: string;
  employeeId: string;
  call: ToolCall;
  /** The tool name the gateway authorized this call under (differs from `call.tool` for exec). */
  authorizedTool: string;
  /** Effective constraints from the gateway's `allow` decision. Tools must enforce them. */
  constraints: Grant["constraints"];
  /** Set when the gateway consumed a receipt for this exact call (an approved external write). */
  receiptId?: string;
  signal: AbortSignal;
  /** The run's context archive (for search_archive). */
  archive: ContextArchive;
}

export interface ToolExecResult {
  content: string;
  isError?: boolean;
  /** Where the content came from, if outside the trust boundary. */
  taint?: Taint;
}

interface ToolBase {
  /**
   * Documentation for the model and a hint for the gateway. The gateway's own catalog is
   * authoritative for the action class; this one is never trusted for policy.
   */
  spec: ToolSpec;
  /** Output always comes from outside the trust boundary (web, MCP): the runner taints it. */
  untrusted?: boolean;
}

/** Executed in the runtime after `gateway.authorize` allows it. */
export interface LocalTool extends ToolBase {
  executor: "local";
  /**
   * The name to present to the gateway when it differs from the model-facing name. Used so a tool
   * can pick the stricter catalog entry for a given call (exec without a sandbox is authorized as
   * `exec.unsandboxed`, which the catalog does not know and therefore treats as irreversible).
   * Must be deterministic for the same args, because receipts bind to the authorized name.
   *
   * It also runs before the gateway sees the call, with the same `args` object the loop then sends
   * to the gateway and to `execute`, so a tool may complete its own call here (git adds the push
   * URL it resolved as `remoteUrl`, so the receipt binds it). It must not throw.
   */
  gatewayName?: (args: Record<string, unknown>) => string | Promise<string>;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecResult>;
}

/**
 * Executed in-process with no gateway round trip: it only reads state the model already holds
 * (its own archived transcript) and has no side effects. Everything with a side effect is local
 * or vault-side and goes through the gateway.
 */
export interface InternalTool extends ToolBase {
  executor: "internal";
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecResult>;
}

/** Executed inside vaultd through `gateway.invoke` (for example `net.fetch`). */
export interface VaultTool extends ToolBase {
  executor: "vault";
}

export type RegisteredTool = LocalTool | VaultTool | InternalTool;

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  constructor(tools: RegisteredTool[] = []) {
    for (const t of tools) this.register(t);
  }

  register(tool: RegisteredTool): this {
    ToolSpecSchema.parse(tool.spec);
    if (this.tools.has(tool.spec.name))
      throw new Error(`tool already registered: ${tool.spec.name}`);
    this.tools.set(tool.spec.name, tool);
    return this;
  }

  unregister(name: string): void {
    this.tools.delete(name);
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  specs(): ToolSpec[] {
    return [...this.tools.values()].map((t) => t.spec);
  }

  names(): string[] {
    return [...this.tools.keys()];
  }
}

/** A tool's input failed validation; the message is safe to show the model. */
export class ToolInputError extends Error {
  override readonly name = "ToolInputError";
}

/** Parse tool args with zod and turn failures into a short, model-readable message. */
export function parseArgs<T extends z.ZodType>(schema: T, args: unknown): z.infer<T> {
  const r = schema.safeParse(args);
  if (!r.success) {
    const issues = r.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".") || "(input)"}: ${i.message}`)
      .join("; ");
    throw new ToolInputError(`invalid input: ${issues}`);
  }
  return r.data;
}

/** JSON Schema for the model, kept next to the zod schema that actually validates. */
export const jsonSchema = (schema: z.ZodType): Record<string, unknown> => {
  const s = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  delete s.$schema;
  return s;
};
