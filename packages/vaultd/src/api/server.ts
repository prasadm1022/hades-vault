/**
 * vaultd's HTTP server: a versioned JSON API over a Unix domain socket (or loopback TCP with a
 * bearer secret where sockets are unavailable).
 *
 * Two listeners, never one: the runtime-facing listener serves only `RUNTIME_ROUTES` (nothing
 * that decides, redeems or resets), and the optional console-facing listener serves only
 * `CONSOLE_ROUTES` on its own socket (and, over TCP, its own secret). The agent runtime is
 * given the first endpoint and nothing else, so the approval `decide` methods are not even a
 * route it can name: they answer 404.
 *
 * Every request is checked in this order and fails closed at the first problem: transport
 * credentials, method and path, content type, body size, UTF-8 and JSON, JSON safety (depth,
 * `__proto__`), the route's zod envelope, and then the service's own zod schema. A bad request
 * costs the server a parse and an error object, never a crash or an audit entry.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { dirname } from "node:path";
import type {
  ApprovalCard,
  EgressRequest,
  NewApprovalCard,
  TokenRequest,
  ToolCall,
} from "@hades/schemas";
import { z } from "zod";
import type { DecideInput } from "../approvals";
import { VaultdError } from "../errors";
import { MAX_TOKEN_BYTES } from "../tokens";
import {
  API_VERSION,
  ApiError,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_WAIT_MS,
  ISSUER_HEADER,
  isIssuerRoute,
  statusForCode,
  type Audience,
  type ConsoleRoute,
  type Endpoint,
  type RuntimeRoute,
} from "./protocol";
import type { ConsoleApi, VaultPorts } from "./types";

export type ListenSpec =
  /** `issuerSecret` (runtime listener only): generated when absent, returned in the endpoint. */
  | { kind: "unix"; path: string; issuerSecret?: string }
  /** Loopback only. A secret is generated when none is given; it comes back in the endpoint. */
  | {
      kind: "tcp";
      host?: "127.0.0.1" | "::1";
      port?: number;
      secret?: string;
      issuerSecret?: string;
    };

export interface ServerLimits {
  /** Largest request body. Default 2 MiB. */
  maxBodyBytes?: number;
  /** Longest one `approvals/wait` holds a connection. Default 25 s. */
  maxWaitMs?: number;
  /** Open connections per listener. Default 128. */
  maxConnections?: number;
  /** Time allowed to receive a whole request. Default 30 s. */
  requestTimeoutMs?: number;
  /** Time allowed to receive the request headers. Default 10 s. */
  headersTimeoutMs?: number;
  /** Largest header block. Default 16 KiB. */
  maxHeaderBytes?: number;
}

export interface ServerOptions {
  runtime: VaultPorts;
  /** Without it no console listener can be started. */
  console?: ConsoleApi;
  limits?: ServerLimits;
  /** Applied to every error message before it leaves (the vault scrubber in the daemon). */
  redact?: (s: string) => string;
}

export interface ServerStats {
  requests: number;
  ok: number;
  /** Rejected or failed requests by error code. */
  errors: Record<string, number>;
}

interface RouteCtx {
  signal: AbortSignal;
  maxWaitMs: number;
}
interface RouteDef {
  schema: z.ZodType;
  run(params: never, ctx: RouteCtx): Promise<unknown>;
}

const route = <S extends z.ZodType>(
  schema: S,
  run: (p: z.infer<S>, ctx: RouteCtx) => Promise<unknown>,
): RouteDef => ({ schema, run: run as RouteDef["run"] });

// Envelope schemas: shape and size only. The payloads (a tool call, a token request, a card)
// are validated by the service that owns them, so a refusal carries the same code in process
// and over the socket, and a bad call is audited by the gateway rather than dropped here.
const Obj = z.record(z.string(), z.unknown());
const IdStr = z.string().min(1).max(256);
const TokenStr = z.string().max(MAX_TOKEN_BYTES);
const Who = z.string().max(256);
const Reason = z.string().max(2000);
const Empty = z.strictObject({});

const waitParams = z.strictObject({ id: IdStr, timeoutMs: z.int().positive().optional() });

/** Long-poll: hold until the card is decided or expires, or `maxWaitMs`, then report as is. */
async function waitForCard(
  api: Pick<VaultPorts["approvals"], "wait" | "get">,
  p: z.infer<typeof waitParams>,
  ctx: RouteCtx,
): Promise<ApprovalCard> {
  const ms = Math.min(p.timeoutMs ?? ctx.maxWaitMs, ctx.maxWaitMs);
  const ac = new AbortController();
  let timedOut = false;
  const onAbort = (): void => ac.abort();
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, ms);
  try {
    return await api.wait(p.id, { signal: ac.signal });
  } catch (e) {
    if (timedOut) {
      const c = await api.get(p.id);
      if (c) return c; // still pending: the client asks again
    }
    throw e;
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", onAbort);
  }
}

const readRoutes = (a: Pick<ConsoleApi, "get" | "list" | "wait">) => ({
  "approvals/get": route(z.strictObject({ id: IdStr }), async (p) => (await a.get(p.id)) ?? null),
  "approvals/list": route(z.strictObject({ status: z.string().max(32).optional() }), (p) =>
    a.list(p.status ? { status: p.status as ApprovalCard["status"] } : undefined),
  ),
  "approvals/wait": route(waitParams, (p, ctx) => waitForCard(a, p, ctx)),
});

function runtimeRoutes(api: VaultPorts): Record<RuntimeRoute, RouteDef> {
  return {
    "audit/append": route(z.strictObject({ entry: Obj }), (p) =>
      api.audit.append(p.entry as Parameters<VaultPorts["audit"]["append"]>[0]),
    ),
    "approvals/request": route(z.strictObject({ card: Obj }), (p) =>
      api.approvals.request(p.card as NewApprovalCard),
    ),
    ...readRoutes(api.approvals),
    "tokens/issue": route(z.strictObject({ req: Obj }), (p) =>
      api.tokens.issue(p.req as unknown as TokenRequest),
    ),
    "tokens/revoke": route(z.strictObject({ jti: IdStr }), async (p) => {
      await api.tokens.revoke(p.jti);
      return null;
    }),
    "tokens/kill-all": route(z.strictObject({ reason: Reason }), async (p) => {
      await api.tokens.killAll(p.reason);
      return null;
    }),
    "gateway/invoke": route(z.strictObject({ call: Obj, token: TokenStr }), (p) =>
      api.gateway.invoke(p.call as unknown as ToolCall, p.token),
    ),
    "gateway/authorize": route(z.strictObject({ call: Obj, token: TokenStr }), (p) =>
      api.gateway.authorize(p.call as unknown as ToolCall, p.token),
    ),
    "gateway/report": route(
      z.strictObject({ call: Obj, token: TokenStr, result: Obj }),
      async (p) => {
        await api.gateway.report(
          p.call as unknown as ToolCall,
          p.token,
          p.result as Parameters<VaultPorts["gateway"]["report"]>[2],
        );
        return null;
      },
    ),
    "egress/fetch": route(z.strictObject({ req: Obj, token: TokenStr }), (p) =>
      api.egress.fetch(p.req as unknown as EgressRequest, p.token),
    ),
  };
}

function consoleRoutes(api: ConsoleApi): Record<ConsoleRoute, RouteDef> {
  return {
    ...readRoutes(api),
    "approvals/digest": route(Empty, () => api.digest()),
    "approvals/decide": route(
      z.strictObject({
        cardId: IdStr,
        decision: z.string().max(16),
        by: Who,
        stepUp: z.unknown().optional(),
      }),
      (p) =>
        api.decide(p.cardId, { decision: p.decision, by: p.by, stepUp: p.stepUp } as DecideInput),
    ),
    "taint/clear": route(
      z.strictObject({ runId: IdStr, by: Who, stepUp: z.unknown().optional() }),
      async (p) => {
        await api.clearTaint(p.runId, p.by, p.stepUp);
        return null;
      },
    ),
    "kill/state": route(Empty, () => api.killState()),
    "kill/all": route(z.strictObject({ reason: Reason }), async (p) => {
      await api.killAll(p.reason);
      return null;
    }),
    "kill/reset": route(z.strictObject({ by: Who, stepUp: z.unknown().optional() }), async (p) => {
      await api.resetKill(p.by, p.stepUp);
      return null;
    }),
  };
}

// ----------------------------------------------------------------- request helpers

const MAX_JSON_DEPTH = 32;

/** Rejects what JSON.parse allows but no vaultd request needs: deep nesting and `__proto__`. */
function assertSafeJson(v: unknown, depth = 0): void {
  if (v === null || typeof v !== "object") return;
  if (depth >= MAX_JSON_DEPTH) throw new ApiError("bad-request", "request is nested too deeply");
  if (Array.isArray(v)) {
    for (const x of v) assertSafeJson(x, depth + 1);
    return;
  }
  for (const k of Object.keys(v)) {
    if (k === "__proto__") throw new ApiError("bad-request", "request has a forbidden key");
    assertSafeJson((v as Record<string, unknown>)[k], depth + 1);
  }
}

function parseBody(buf: Buffer): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new ApiError("bad-request", "request body is not valid UTF-8");
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new ApiError("bad-request", "request body is not valid JSON");
  }
  assertSafeJson(v);
  return v;
}

function readBody(req: http.IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = req.headers["content-length"];
    if (declared !== undefined) {
      const n = Number(declared);
      if (!/^\d+$/.test(declared) || !Number.isSafeInteger(n))
        return reject(new ApiError("bad-request", "invalid content-length"));
      if (n > max) return reject(new ApiError("too-large", "request body is too large"));
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (e: ApiError): void => {
      if (!settled) {
        settled = true;
        reject(e);
      }
    };
    req.on("data", (c: Buffer) => {
      if (settled) return; // keep draining; the response closes the connection
      size += c.length;
      if (size > max) return fail(new ApiError("too-large", "request body is too large"));
      chunks.push(c);
    });
    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on("error", () => fail(new ApiError("bad-request", "request was interrupted")));
    req.on("aborted", () => fail(new ApiError("bad-request", "request was interrupted")));
  });
}

function describeZod(e: z.ZodError): string {
  const i = e.issues[0];
  const where = i && i.path.length > 0 ? ` at ${i.path.map(String).join(".")}` : "";
  return `invalid request${where}`.slice(0, 200);
}

const digest = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();

interface Listener {
  audience: Audience;
  server: http.Server;
  endpoint: Endpoint;
  routes: Record<string, RouteDef>;
  /** Present for TCP: the bearer secret's digest, compared in constant time. */
  secret?: Buffer;
  /** Runtime listener: the issuer credential's digest, required by `ISSUER_ROUTES`. */
  issuer?: Buffer;
  allowedHosts?: Set<string>;
  inflight: Set<AbortController>;
}

const LOOPBACK = new Set(["127.0.0.1", "::1"]);

export class VaultdServer {
  private readonly listeners: Listener[] = [];
  private readonly limits: Required<ServerLimits>;
  private readonly counters: ServerStats = { requests: 0, ok: 0, errors: {} };
  private closed = false;

  constructor(private readonly o: ServerOptions) {
    const l = o.limits ?? {};
    this.limits = {
      maxBodyBytes: l.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
      maxWaitMs: l.maxWaitMs ?? DEFAULT_MAX_WAIT_MS,
      maxConnections: l.maxConnections ?? 128,
      requestTimeoutMs: l.requestTimeoutMs ?? 30_000,
      headersTimeoutMs: l.headersTimeoutMs ?? 10_000,
      maxHeaderBytes: l.maxHeaderBytes ?? 16 * 1024,
    };
  }

  stats(): ServerStats {
    return { ...this.counters, errors: { ...this.counters.errors } };
  }

  /** Starts the listeners and returns where they are. Call once. */
  async listen(spec: {
    runtime: ListenSpec;
    console?: ListenSpec;
  }): Promise<{ runtime: Endpoint; console?: Endpoint }> {
    if (this.closed || this.listeners.length > 0)
      throw new Error("vaultd: the server was already started");
    if (spec.console && !this.o.console)
      throw new Error("vaultd: a console listener needs a console API");
    try {
      const runtime = await this.start("runtime", spec.runtime, runtimeRoutes(this.o.runtime));
      const consoleEp =
        spec.console && this.o.console
          ? await this.start("console", spec.console, consoleRoutes(this.o.console))
          : undefined;
      return { runtime, ...(consoleEp ? { console: consoleEp } : {}) };
    } catch (e) {
      await this.close();
      throw e;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const all = this.listeners.splice(0);
    await Promise.all(
      all.map(async (l) => {
        for (const ac of l.inflight) ac.abort(); // wake any long-poll so it can finish
        await new Promise<void>((resolve) => {
          l.server.close(() => resolve());
          l.server.closeAllConnections();
        });
        if (l.endpoint.kind === "unix") rmSync(l.endpoint.path, { force: true });
      }),
    );
  }

  // ------------------------------------------------------------ startup

  private async start(
    audience: Audience,
    spec: ListenSpec,
    routes: Record<string, RouteDef>,
  ): Promise<Endpoint> {
    const server = http.createServer({
      maxHeaderSize: this.limits.maxHeaderBytes,
      requestTimeout: this.limits.requestTimeoutMs,
      headersTimeout: this.limits.headersTimeoutMs,
      keepAliveTimeout: 5_000,
    });
    server.maxConnections = this.limits.maxConnections;
    server.maxHeadersCount = 64;
    const listener: Listener = {
      audience,
      server,
      routes,
      inflight: new Set(),
      endpoint: { kind: "unix", path: "" },
    };
    server.on("request", (req, res) => {
      this.handle(listener, req, res).catch(() => res.destroy());
    });
    server.on("clientError", (err: NodeJS.ErrnoException, socket) => {
      this.count("bad-request");
      if (!socket.writable) return socket.destroy();
      const status =
        err.code === "HPE_HEADER_OVERFLOW"
          ? "431 Request Header Fields Too Large"
          : "400 Bad Request";
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    });
    server.on("error", () => this.count("server-error"));

    // A second credential, distinct from the one that reaches the listener: whoever holds only
    // the run endpoint cannot issue tokens, revoke them or engage the kill switch.
    if (spec.issuerSecret !== undefined && audience !== "runtime")
      throw new Error("vaultd: only the runtime listener has an issuer credential");
    const issuerSecret =
      audience === "runtime"
        ? (spec.issuerSecret ?? randomBytes(32).toString("base64url"))
        : undefined;
    if (issuerSecret !== undefined) {
      if (issuerSecret.length < 32)
        throw new Error("vaultd: the issuer secret must be 32+ characters");
      if (spec.kind === "tcp" && issuerSecret === spec.secret)
        throw new Error("vaultd: the issuer secret must differ from the bearer secret");
      listener.issuer = digest(issuerSecret);
    }
    const issuerPart = issuerSecret !== undefined ? { issuerSecret } : {};
    if (spec.kind === "unix") {
      await listenUnix(server, spec.path);
      listener.endpoint = { kind: "unix", path: spec.path, ...issuerPart };
    } else {
      const host = spec.host ?? "127.0.0.1";
      if (!LOOPBACK.has(host)) throw new Error("vaultd: TCP listeners are loopback only");
      const secret = spec.secret ?? randomBytes(32).toString("base64url");
      if (secret.length < 32) throw new Error("vaultd: the bearer secret must be 32+ characters");
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host, port: spec.port ?? 0 }, () => {
          server.off("error", reject);
          resolve();
        });
      });
      const port = (server.address() as net.AddressInfo).port;
      listener.endpoint = { kind: "tcp", host, port, secret, ...issuerPart };
      listener.secret = digest(secret);
      const h = host === "::1" ? "[::1]" : host;
      listener.allowedHosts = new Set([`${h}:${port}`, `localhost:${port}`]);
    }
    this.listeners.push(listener);
    return listener.endpoint;
  }

  // ------------------------------------------------------------ requests

  private count(code: string): void {
    this.counters.errors[code] = (this.counters.errors[code] ?? 0) + 1;
  }

  private async handle(
    l: Listener,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    this.counters.requests++;
    const ac = new AbortController();
    l.inflight.add(ac);
    res.on("close", () => {
      if (!res.writableFinished) ac.abort(); // the caller went away: stop long-polls
      l.inflight.delete(ac);
    });
    try {
      this.checkTransport(l, req);
      const url = req.url ?? "";
      if (req.method === "GET" && url === `/${API_VERSION}/health`) {
        return this.send(res, 200, {
          ok: true,
          result: { version: API_VERSION, audience: l.audience },
        });
      }
      const { def, name } = this.lookup(l, req, url);
      this.checkIssuer(l, req, name);
      const type = req.headers["content-type"] ?? "";
      if (!/^application\/json\s*(;\s*charset=utf-8\s*)?$/i.test(type))
        throw new ApiError("unsupported-media-type", "content-type must be application/json");
      const body = parseBody(await readBody(req, this.limits.maxBodyBytes));
      const params = def.schema.safeParse(body);
      if (!params.success) throw new ApiError("bad-request", describeZod(params.error));
      const result = await def.run(params.data as never, {
        signal: ac.signal,
        maxWaitMs: this.limits.maxWaitMs,
      });
      this.counters.ok++;
      this.send(res, 200, { ok: true, result: result === undefined ? null : result });
    } catch (e) {
      this.sendError(res, e);
    }
  }

  private checkTransport(l: Listener, req: http.IncomingMessage): void {
    if (!l.secret) return; // Unix socket: the directory's permissions are the credential
    // Browsers attach Origin to cross-site requests; vaultd has no use for them.
    if (req.headers.origin !== undefined) throw new ApiError("unauthorized", "request refused");
    if (!req.headers.host || !l.allowedHosts?.has(req.headers.host.toLowerCase()))
      throw new ApiError("unauthorized", "request refused");
    const auth = req.headers.authorization ?? "";
    const m = /^Bearer ([A-Za-z0-9._~+/=-]{1,512})$/.exec(auth);
    if (!m || !timingSafeEqual(digest(m[1] as string), l.secret))
      throw new ApiError("unauthorized", "missing or invalid credentials");
  }

  /** Routes that mint or revoke authority need the issuer credential as well (constant time). */
  private checkIssuer(l: Listener, req: http.IncomingMessage, name: string): void {
    if (!l.issuer || !isIssuerRoute(name)) return;
    const v = req.headers[ISSUER_HEADER];
    if (
      typeof v !== "string" ||
      !/^[A-Za-z0-9._~+/=-]{1,512}$/.test(v) ||
      !timingSafeEqual(digest(v), l.issuer)
    )
      throw new ApiError("unauthorized", "the issuer credential is required");
  }

  private lookup(
    l: Listener,
    req: http.IncomingMessage,
    url: string,
  ): { def: RouteDef; name: string } {
    const prefix = l.audience === "console" ? `/${API_VERSION}/console/` : `/${API_VERSION}/`;
    // Exact paths only: no query, no encoding, no dot segments.
    if (!url.startsWith(prefix) || !/^[a-z0-9/-]+$/.test(url))
      throw new ApiError("not-found", "unknown route");
    const name = url.slice(prefix.length);
    const def = Object.hasOwn(l.routes, name) ? l.routes[name] : undefined;
    if (!def) throw new ApiError("not-found", "unknown route");
    if (req.method !== "POST") throw new ApiError("method-not-allowed", "use POST");
    return { def, name };
  }

  private send(res: http.ServerResponse, status: number, body: unknown, close = false): void {
    if (res.headersSent || res.destroyed) return;
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": payload.length,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(close ? { connection: "close" } : {}),
      ...(status === 405 ? { allow: "POST" } : {}),
      ...(status === 401 ? { "www-authenticate": "Bearer" } : {}),
    });
    res.end(payload);
  }

  private sendError(res: http.ServerResponse, e: unknown): void {
    let code = "internal";
    let message = "internal error";
    if (e instanceof VaultdError) {
      code = e.code;
      message = e.message.slice(0, 500);
    }
    this.count(code);
    if (this.o.redact) message = this.o.redact(message);
    try {
      this.send(res, statusForCode(code), { ok: false, error: { code, message } }, true);
    } catch {
      res.destroy();
    }
  }
}

async function listenUnix(server: http.Server, path: string): Promise<void> {
  if (path.length === 0 || path.length > 100) throw new Error("vaultd: socket path is too long");
  const dir = statSync(dirname(path));
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || (uid !== undefined && dir.uid !== uid)) {
    // The socket is only as private as the directory that holds it.
    throw new Error("vaultd: the socket directory must be private (0700) and owned by this user");
  }
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatSync(path);
  } catch {
    existing = undefined;
  }
  if (existing) {
    if (!existing.isSocket()) throw new Error("vaultd: the socket path exists and is not a socket");
    const alive = await new Promise<boolean>((resolve) => {
      const c = net.connect(path);
      c.once("connect", () => {
        c.destroy();
        resolve(true);
      });
      c.once("error", () => resolve(false));
    });
    if (alive) throw new Error("vaultd: another instance is already listening on this socket");
    rmSync(path); // a stale socket left by a crash
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
  chmodSync(path, 0o600);
}
