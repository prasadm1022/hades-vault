/**
 * The four endpoints the animated console speaks (`hades-vault-dashboard/src/data/sources/vault.ts`):
 *
 *   GET  /v1/trace/snapshot      the current company as one `company.boot` event
 *   GET  /v1/trace/stream        SSE, one event per `data:` line, `id:` is the cursor
 *   GET  /v1/trace/events        the same events, batched for the polling fallback
 *   POST /v1/operator/{action}   halt | nudge | comfort | approval
 *
 * All four read the same append-only bus. A snapshot is a projection of live tables stamped with a
 * reserved cursor; the stream and the poller read everything after a cursor. No raw table ever
 * leaves this module.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ApprovalCard } from "@hades/schemas";
import type { CompanyBoot, TraceEvent } from "./events";
import type { TraceBus } from "./bus";
import { Projection, type OrgTables } from "./projection";
import { CompanyWatcher, type ApprovalReader } from "./watch";
import { Operator, type OperatorResult } from "./operator";

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const DEFAULT_ORIGINS = ["http://localhost:5210", "http://127.0.0.1:5210"];
const MAX_BODY = 64 * 1024;

export interface TraceAppOptions {
  bus: TraceBus;
  /** Reads the live tables. Called on every snapshot and every delta tick. */
  tables: () => OrgTables;
  now?: () => Date;
  approvals?: ApprovalReader | undefined;
  decide?:
    | ((
        cardId: string,
        input: { decision: "approve" | "deny"; by: string; stepUp?: unknown },
      ) => Promise<ApprovalCard>)
    | undefined;
  killAll?: ((reason: string) => Promise<void>) | undefined;
  reconcile?: (() => Promise<void>) | undefined;
  approver: string;
  passphrase?: (() => string | undefined) | undefined;
  deptOfSeat?: ((seatId: string) => string | undefined) | undefined;
  /** Exact origins allowed to call from a browser. */
  origins?: readonly string[];
  /** When set, every request needs `Authorization: Bearer <token>`. The SSE route also takes `?token=`. */
  token?: string | undefined;
  /** How often the SSE handler checks the bus. */
  pollMs?: number;
  /** Comment heartbeat cadence. */
  heartbeatMs?: number;
  /** How often the org tables are diffed. */
  watchMs?: number;
  metricsMs?: number;
  metrics?: (() => object | undefined) | undefined;
  /** Tests that drive `watcher.sync` themselves turn the interval off. */
  startWatching?: boolean;
}

export interface TraceApp {
  handler(req: IncomingMessage, res: ServerResponse): void;
  watcher: CompanyWatcher;
  operator: Operator;
  close(): void;
}

/** The boot event after a HALT: stopped seats are blocked, idle seats stay idle. */
const halted = (boot: CompanyBoot): CompanyBoot => ({
  ...boot,
  seats: boot.seats.map((s) =>
    s.status === "idle" ? s : { ...s, status: "blocked" as const, activity: "company halted" },
  ),
});

export const createTraceApp = (opts: TraceAppOptions): TraceApp => {
  const bus = opts.bus;
  const now = opts.now ?? (() => new Date());
  const origins = new Set(opts.origins ?? DEFAULT_ORIGINS);
  const clients = new Set<() => void>();
  const pollMs = opts.pollMs ?? 250;
  const heartbeatMs = opts.heartbeatMs ?? 15_000;

  const watcher = new CompanyWatcher({
    bus,
    tables: opts.tables,
    now,
    ...(opts.approvals ? { approvals: opts.approvals } : {}),
    pollMs: opts.watchMs ?? 1000,
    ...(opts.metricsMs !== undefined ? { metricsMs: opts.metricsMs } : {}),
    ...(opts.metrics ? { metrics: opts.metrics } : {}),
  });

  const operator = new Operator({
    bus,
    watcher,
    ...(opts.decide ? { decide: opts.decide } : {}),
    ...(opts.killAll ? { killAll: opts.killAll } : {}),
    ...(opts.reconcile ? { reconcile: opts.reconcile } : {}),
    approver: opts.approver,
    ...(opts.passphrase ? { passphrase: opts.passphrase } : {}),
    ...(opts.deptOfSeat ? { deptOfSeat: opts.deptOfSeat } : {}),
  });

  if (opts.startWatching !== false) watcher.start();

  const cors = (req: IncomingMessage, res: ServerResponse): void => {
    const origin = req.headers.origin;
    if (origin && origins.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Last-Event-ID, Content-Type");
    res.setHeader("Access-Control-Max-Age", "600");
  };

  const authorized = (req: IncomingMessage, url: URL): boolean => {
    if (!opts.token) return true;
    if (req.headers.authorization === `Bearer ${opts.token}`) return true;
    // EventSource cannot set headers; the stream may carry the token in the query instead.
    return url.pathname.endsWith("/stream") && url.searchParams.get("token") === opts.token;
  };

  const json = (res: ServerResponse, status: number, body: unknown): void => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(text),
      "Cache-Control": "no-store",
    });
    res.end(text);
  };

  const readBody = async (req: IncomingMessage): Promise<unknown> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const b = chunk as Buffer;
      size += b.length;
      if (size > MAX_BODY) throw new Error("body too large");
      chunks.push(b);
    }
    if (size === 0) return {};
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  };

  const snapshot = async (res: ServerResponse): Promise<void> => {
    let tables: OrgTables;
    try {
      tables = opts.tables();
    } catch (e) {
      json(res, 503, { error: `the company store is not readable: ${messageOf(e)}` });
      return;
    }
    const ts = bus.reserve(Math.max(bus.head(), now().getTime()));
    const boot = new Projection(tables).boot(ts, now());
    // The boot payload has no approvals array; replay the queue after its cursor. This awaits, so
    // the watcher may append state deltas meanwhile — they get ts > boot.ts and are delivered.
    await watcher.replayPending();
    json(res, 200, watcher.isHalted() ? halted(boot) : boot);
  };

  const stream = (req: IncomingMessage, res: ServerResponse, url: URL): void => {
    const header = req.headers["last-event-id"];
    const raw = Array.isArray(header) ? header[0] : header;
    const asked = Number(raw ?? url.searchParams.get("after") ?? 0);
    let cursor = Number.isFinite(asked) && asked > 0 ? asked : 0;

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");

    let closed = false;
    let sent = 0;
    const write = (events: readonly TraceEvent[]): void => {
      for (const e of events) {
        res.write(`id: ${e.ts}\ndata: ${JSON.stringify(e)}\n\n`);
        cursor = Math.max(cursor, e.ts);
        sent += 1;
      }
    };

    const drain = (): void => {
      // A cap per connection keeps one very old log from pinning the response; the rest follows
      // on the next tick.
      while (!closed && sent < 20_000) {
        const batch = bus.readAfter(cursor, 1000);
        if (batch.length === 0) break;
        write(batch);
      }
    };

    drain();
    const poll = setInterval(drain, pollMs);
    const beat = setInterval(() => {
      if (!closed && !res.writableEnded) res.write(`: heartbeat ${Date.now()}\n\n`);
    }, heartbeatMs);
    poll.unref?.();
    beat.unref?.();

    const done = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(poll);
      clearInterval(beat);
      clients.delete(done);
      res.end();
    };
    clients.add(done);
    req.on("close", done);
    res.on("close", done);
    res.on("error", done);
  };

  const events = (res: ServerResponse, url: URL): void => {
    const asked = Number(url.searchParams.get("after") ?? 0);
    const after = Number.isFinite(asked) && asked > 0 ? asked : 0;
    const batch = bus.readAfter(after, 2000);
    const cursor = batch.length ? (batch[batch.length - 1]?.ts ?? after) : after;
    json(res, 200, { events: batch, cursor });
  };

  const operate = async (
    req: IncomingMessage,
    res: ServerResponse,
    action: string,
  ): Promise<void> => {
    let body: unknown;
    try {
      body = await readBody(req);
    } catch {
      json(res, 400, { ok: false, error: "the operator body must be JSON" });
      return;
    }
    const out: OperatorResult = await operator.run(action, body);
    json(res, out.status, out.body);
  };

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? "/", "http://trace.invalid");
    cors(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    if (!authorized(req, url)) {
      json(res, 401, { error: "unauthorized" });
      return;
    }

    const { pathname } = url;
    if (req.method === "GET" && pathname === "/v1/trace/snapshot") {
      void snapshot(res);
      return;
    }
    if (req.method === "GET" && pathname === "/v1/trace/stream") {
      stream(req, res, url);
      return;
    }
    if (req.method === "GET" && pathname === "/v1/trace/events") {
      events(res, url);
      return;
    }
    if (req.method === "POST" && pathname.startsWith("/v1/operator/")) {
      void operate(req, res, pathname.slice("/v1/operator/".length));
      return;
    }
    json(res, 404, { error: "no route" });
  };

  return {
    handler,
    watcher,
    operator,
    close: () => {
      watcher.stop();
      for (const done of [...clients]) done();
      clients.clear();
    },
  };
};

export interface ListeningTrace {
  app: TraceApp;
  port: number;
  origin: string;
  close(): Promise<void>;
}

/** Bind on loopback and serve the four routes. */
export async function listenTrace(
  app: TraceApp,
  opts: { host?: string; port?: number } = {},
): Promise<ListeningTrace> {
  const host = opts.host ?? "127.0.0.1";
  if (!LOOPBACK.has(host)) throw new Error("the trace server only listens on a loopback address");
  const server: Server = createServer({ maxHeaderSize: 16 * 1024 }, app.handler);
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port: opts.port ?? 8787 }, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  return {
    app,
    port,
    origin: `http://${host === "::1" ? "[::1]" : host}:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        app.close();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

const messageOf = (e: unknown): string =>
  (e instanceof Error ? e.message : "unknown error").replace(/\s+/g, " ").slice(0, 200);
