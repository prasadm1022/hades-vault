/**
 * MCP client pool. Connects to stdio MCP servers with the official SDK and turns each allowed
 * server tool into a runtime tool.
 *
 * Trust model: an MCP server is third-party code. Everything it says is untrusted.
 * - Only tools on the operator's per-server allowlist are exposed; anything else the server lists
 *   is ignored and cannot be called.
 * - The action class of an exposed tool comes from the operator's config, never from the server.
 *   A tool with no class gets the most restrictive one (`irreversible`), so it needs a
 *   human-approved card until an operator classifies it. The gateway's own catalog stays
 *   authoritative: `catalog()` lists what to register there.
 * - Every result, error text included, is marked untrusted, so the run is tainted and the model
 *   sees the content inside the untrusted envelope. Tool descriptions are clipped and flattened
 *   to one line because they are model-visible text written by the server.
 * - The server process gets a minimal environment plus the operator's non-secret `env`. Names that
 *   look like credentials are refused: credentials reach the world through the vault's egress
 *   broker by handle, not through a child process environment.
 * - Calls have a timeout and honour the run's abort signal; `close()` stops every child process.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ActionClass, ToolSpec as ToolSpecSchema, type Taint, type ToolSpec } from "@hades/schemas";
import { AbortError, clip } from "../errors";
import type { LocalTool, RegisteredTool, ToolExecResult } from "../tools/registry";

/** The strictest class: unknown tools always need a human-approved card. */
export const MOST_RESTRICTIVE_CLASS: ActionClass = "irreversible";

const CREDENTIAL_ENV = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTH)(?:_|$)/i;

export const McpServerConfig = z
  .object({
    /** Short name used in tool names: `mcp.<name>.<tool>`. */
    name: z.string().regex(/^[a-z][a-z0-9_-]{0,23}$/, "lowercase letters, digits, - and _"),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    /** Non-secret environment for the child process, on top of a minimal safe default. */
    env: z.record(z.string(), z.string()).default({}),
    cwd: z.string().optional(),
    /** Allowlist: the only tools of this server that are exposed. */
    allow: z.array(z.string().min(1).max(128)).default([]),
    /** Operator-assigned class per allowed tool. Tools missing here get `defaultClass`. */
    classes: z.record(z.string(), ActionClass).default({}),
    defaultClass: ActionClass.default(MOST_RESTRICTIVE_CLASS),
    callTimeoutMs: z.int().min(10).max(600_000).default(30_000),
    connectTimeoutMs: z.int().min(10).max(120_000).default(15_000),
    /** Result text beyond this is cut. */
    maxOutputChars: z
      .int()
      .min(100)
      .max(1_000_000)
      .default(64 * 1024),
  })
  .superRefine((c, ctx) => {
    for (const k of Object.keys(c.env))
      if (CREDENTIAL_ENV.test(k))
        ctx.addIssue({
          code: "custom",
          message: `env var ${k} looks like a credential; credentials go through the vault, not a child environment`,
          path: ["env", k],
        });
    for (const t of Object.keys(c.classes))
      if (!c.allow.includes(t))
        ctx.addIssue({
          code: "custom",
          message: `class given for ${t}, which is not on the allowlist`,
          path: ["classes", t],
        });
  });
export type McpServerConfigInput = z.input<typeof McpServerConfig>;
export type McpServerSettings = z.output<typeof McpServerConfig>;

export class McpConfigError extends Error {
  override readonly name = "McpConfigError";
}

export interface McpConnectReport {
  connected: string[];
  /** Servers that did not start or answer. Their tools are not registered. */
  failed: { server: string; error: string }[];
  /** Tools skipped, with the reason: not on the allowlist is not reported, only odd ones. */
  skipped: { server: string; tool: string; reason: string }[];
  /** Allowlisted tools the server did not offer (usually a typo or version drift). */
  missing: { server: string; tool: string }[];
}

interface Conn {
  cfg: McpServerSettings;
  client: Client;
  transport: StdioClientTransport;
  closed: boolean;
}

const BlockSchema = z.object({ type: z.string() }).loose();
const ResultSchema = z
  .object({
    content: z.array(BlockSchema).default([]),
    isError: z.boolean().optional(),
    structuredContent: z.record(z.string(), z.unknown()).optional(),
  })
  .loose();

/** Server-written text that reaches the model: one line, no control characters, clipped. */
function oneLine(s: string, max: number): string {
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const flat = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");
  // Format characters (bidi overrides, zero-width marks) can disguise text from a human reviewer.
  return flat
    .replace(/\p{Cf}+/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

const approxBytes = (b64: unknown): number =>
  typeof b64 === "string" ? Math.floor((b64.length * 3) / 4) : 0;

/** Render an MCP result as text. Binary content is described, never inlined. */
export function renderMcpContent(res: z.infer<typeof ResultSchema>): string {
  const parts: string[] = [];
  for (const b of res.content) {
    const r = b as Record<string, unknown>;
    switch (b.type) {
      case "text":
        if (typeof r.text === "string") parts.push(r.text);
        break;
      case "image":
      case "audio":
        parts.push(
          `[${b.type} ${oneLine(String(r.mimeType ?? "unknown"), 60)}, about ${approxBytes(r.data)} bytes, not shown]`,
        );
        break;
      case "resource": {
        const res2 = (r.resource ?? {}) as Record<string, unknown>;
        if (typeof res2.text === "string") parts.push(res2.text);
        else
          parts.push(`[binary resource ${oneLine(String(res2.uri ?? "unknown"), 200)} not shown]`);
        break;
      }
      case "resource_link":
        parts.push(`[resource link ${oneLine(String(r.uri ?? "unknown"), 200)}]`);
        break;
      default:
        parts.push(`[unsupported content type ${oneLine(b.type, 40)}]`);
    }
  }
  if (!parts.length && res.structuredContent) parts.push(JSON.stringify(res.structuredContent));
  return parts.join("\n");
}

export class McpPool {
  private readonly configs: McpServerSettings[];
  private readonly conns = new Map<string, Conn>();
  private readonly registered: LocalTool[] = [];
  private connected = false;

  constructor(
    configs: McpServerConfigInput[],
    private readonly o: { clientName?: string; clientVersion?: string } = {},
  ) {
    this.configs = configs.map((c) => {
      const r = McpServerConfig.safeParse(c);
      if (!r.success)
        throw new McpConfigError(
          `invalid MCP server config: ${r.error.issues
            .slice(0, 3)
            .map((i) => `${i.path.join(".") || "(config)"}: ${i.message}`)
            .join("; ")}`,
        );
      return r.data;
    });
    const names = new Set<string>();
    for (const c of this.configs) {
      if (names.has(c.name)) throw new McpConfigError(`duplicate MCP server name: ${c.name}`);
      names.add(c.name);
    }
  }

  /** Start every server, list its tools and register the allowed ones. Call once. */
  async connectAll(): Promise<McpConnectReport> {
    if (this.connected) throw new Error("McpPool.connectAll was already called");
    this.connected = true;
    const report: McpConnectReport = { connected: [], failed: [], skipped: [], missing: [] };
    await Promise.all(this.configs.map((c) => this.connectOne(c, report)));
    // Registration order follows the config, not the connection race.
    const order = new Map(this.configs.map((c, i) => [c.name, i]));
    this.registered.sort(
      (a, b) =>
        (order.get(serverOf(a.spec.name)) ?? 0) - (order.get(serverOf(b.spec.name)) ?? 0) ||
        a.spec.name.localeCompare(b.spec.name),
    );
    return report;
  }

  private async connectOne(cfg: McpServerSettings, report: McpConnectReport): Promise<void> {
    const transport = new StdioClientTransport({
      command: cfg.command,
      args: cfg.args,
      env: cfg.env,
      ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
      // Server stderr can carry anything; it is not forwarded to the host's stderr or kept.
      stderr: "ignore",
    });
    const client = new Client(
      { name: this.o.clientName ?? "hades-runtime", version: this.o.clientVersion ?? "0.0.0" },
      { capabilities: {} },
    );
    const conn: Conn = { cfg, client, transport, closed: false };
    transport.onclose = () => {
      conn.closed = true;
    };
    try {
      await client.connect(transport, { timeout: cfg.connectTimeoutMs });
      const listed = await listAllTools(client, cfg.connectTimeoutMs);
      const offered = new Set(listed.map((t) => t.name));
      for (const t of cfg.allow)
        if (!offered.has(t)) report.missing.push({ server: cfg.name, tool: t });
      const allow = new Set(cfg.allow);
      for (const t of listed) {
        if (!allow.has(t.name)) continue; // not on the allowlist: invisible and uncallable
        const spec = this.specFor(cfg, t, report);
        if (!spec) continue;
        this.registered.push(this.toolFor(conn, t.name, spec));
      }
      this.conns.set(cfg.name, conn);
      report.connected.push(cfg.name);
    } catch (e) {
      conn.closed = true;
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      report.failed.push({
        server: cfg.name,
        error: clip(e instanceof Error ? e.message : String(e), 300),
      });
    }
  }

  private specFor(
    cfg: McpServerSettings,
    t: { name: string; description?: string | undefined; inputSchema: unknown },
    report: McpConnectReport,
  ): ToolSpec | undefined {
    const skip = (reason: string): undefined => {
      report.skipped.push({ server: cfg.name, tool: t.name, reason });
      return undefined;
    };
    const schema = z
      .object({ type: z.literal("object") })
      .loose()
      .safeParse(t.inputSchema);
    if (!schema.success) return skip("input schema is not a JSON Schema object");
    if (JSON.stringify(schema.data).length > 20_000) return skip("input schema is too large");
    const candidate: ToolSpec = {
      name: `mcp.${cfg.name}.${t.name}`,
      description:
        `${oneLine(t.description ?? "", 400)} (tool from MCP server "${cfg.name}"; its output is untrusted)`.trim(),
      inputSchema: schema.data as Record<string, unknown>,
      actionClass: cfg.classes[t.name] ?? cfg.defaultClass,
    };
    const ok = ToolSpecSchema.safeParse(candidate);
    if (!ok.success) return skip("tool name does not fit the runtime's tool name rules");
    return ok.data;
  }

  private toolFor(conn: Conn, remoteName: string, spec: ToolSpec): LocalTool {
    return {
      executor: "local",
      untrusted: true,
      spec,
      execute: (args, ctx) => this.call(conn, remoteName, args, ctx.signal),
    };
  }

  private async call(
    conn: Conn,
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<ToolExecResult> {
    const taint: Taint = { tainted: true, sources: [`mcp:${conn.cfg.name}`] };
    const fail = (content: string): ToolExecResult => ({ content, isError: true, taint });
    if (conn.closed) return fail(`MCP server ${conn.cfg.name} is not connected`);
    try {
      const raw = await conn.client.callTool({ name: tool, arguments: args }, undefined, {
        timeout: conn.cfg.callTimeoutMs,
        signal,
      });
      const res = ResultSchema.parse(raw);
      const text = renderMcpContent(res);
      const body =
        text.length > conn.cfg.maxOutputChars
          ? `${text.slice(0, conn.cfg.maxOutputChars)}\n[output truncated at ${conn.cfg.maxOutputChars} characters]`
          : text;
      return { content: body || "(no output)", ...(res.isError ? { isError: true } : {}), taint };
    } catch (e) {
      if (signal.aborted) throw new AbortError();
      if (e instanceof McpError && e.code === ErrorCode.RequestTimeout)
        return fail(`MCP tool ${tool} timed out after ${conn.cfg.callTimeoutMs} ms`);
      if (e instanceof z.ZodError) return fail("MCP server returned a malformed result");
      return fail(`MCP tool call failed: ${clip(e instanceof Error ? e.message : String(e), 200)}`);
    }
  }

  /** The tools to register in a `ToolRegistry`. */
  tools(): RegisteredTool[] {
    return [...this.registered];
  }

  /**
   * What to register in vaultd's tool catalog so these tools are classified the way the operator
   * said (the gateway never takes the runtime's word for a class). Output is always untrusted.
   */
  catalog(): { name: string; actionClass: ActionClass; untrustedOutput: true }[] {
    return this.registered.map((t) => ({
      name: t.spec.name,
      actionClass: t.spec.actionClass,
      untrustedOutput: true as const,
    }));
  }

  serverNames(): string[] {
    return [...this.conns.keys()];
  }

  /** Stop every server process. Safe to call twice. */
  async close(): Promise<void> {
    const all = [...this.conns.values()];
    this.conns.clear();
    await Promise.allSettled(
      all.map(async (c) => {
        c.closed = true;
        await c.client.close();
      }),
    );
  }
}

const serverOf = (toolName: string): string => toolName.split(".")[1] ?? "";

async function listAllTools(
  client: Client,
  timeout: number,
): Promise<{ name: string; description?: string | undefined; inputSchema: unknown }[]> {
  const out: { name: string; description?: string | undefined; inputSchema: unknown }[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const r = await client.listTools(cursor ? { cursor } : undefined, { timeout });
    out.push(...r.tools);
    cursor = r.nextCursor;
    if (!cursor) break;
  }
  return out;
}
