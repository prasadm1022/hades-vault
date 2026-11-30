/**
 * A mock sandbox server for connector tests: an HTTP service that lives behind the `EgressPort`
 * interface, so nothing opens a socket. It records every request with the fake clock's time,
 * checks the way credentials arrive, and can be told to fail in the ways real services do:
 * error statuses (with `Retry-After`), a dropped connection before or after the request was
 * processed, and answers that are not what the connector expects.
 */
import type { EgressPort, EgressRequest, EgressResponse } from "@hades/schemas";
import type { FakeTime } from "./time";

export interface SandboxCall {
  seq: number;
  /** Fake time the request arrived. */
  at: number;
  request: EgressRequest;
  token: string;
  /** What the sandbox did: the status it sent, or the injected fault. */
  outcome: string;
}

export type Fault =
  | { kind: "status"; status: number; headers?: Record<string, string>; body?: string }
  /** The connection fails and the server never saw the request. */
  | { kind: "drop-before" }
  /** The server processed the request, then the connection failed: the reply is lost. */
  | { kind: "drop-after" }
  /** The route runs, but the answer is replaced with this body (status 200 unless given). */
  | { kind: "garbage"; body: string; status?: number };

export interface RouteRequest {
  params: Record<string, string>;
  query: Record<string, string>;
  headers: Record<string, string>;
  json: unknown;
  /** The idempotency header's value, when sent. */
  key: string | undefined;
}
export interface RouteReply {
  status: number;
  json?: unknown;
  headers?: Record<string, string>;
}
type Handler = (r: RouteRequest) => RouteReply;
interface Route {
  method: string;
  parts: string[];
  handler: Handler;
}

export interface SandboxOptions {
  /** The only host it answers for, like an egress grant. */
  host: string;
  /** The one credential handle it accepts; anything else is a 401. */
  handle: string;
  /** The capability token the connector must pass to the egress port. */
  token: string;
  time: FakeTime;
  idempotencyHeader?: string;
}

export class MockSandbox implements EgressPort {
  readonly calls: SandboxCall[] = [];
  private readonly routes: Route[] = [];
  private faults: { fault: Fault; left: number }[] = [];
  private readonly keyHeader: string;

  constructor(readonly o: SandboxOptions) {
    this.keyHeader = (o.idempotencyHeader ?? "Idempotency-Key").toLowerCase();
  }

  // The control surface the conformance suite reads (`HttpBackend`).
  get handle(): string {
    return this.o.handle;
  }
  get token(): string {
    return this.o.token;
  }
  get hosts(): readonly string[] {
    return [this.o.host];
  }

  /** `path` may hold `:name` segments. */
  route(method: string, path: string, handler: Handler): this {
    this.routes.push({ method, parts: path.split("/"), handler });
    return this;
  }

  /** Apply `fault` to each of the next `times` requests, in the order queued. */
  failNext(fault: Fault, times = 1): this {
    this.faults.push({ fault, left: times });
    return this;
  }

  clearFaults(): void {
    this.faults = [];
  }

  reset(): void {
    this.calls.length = 0;
    this.faults = [];
  }

  private nextFault(): Fault | undefined {
    const f = this.faults[0];
    if (!f) return undefined;
    if (--f.left <= 0) this.faults.shift();
    return f.fault;
  }

  private dispatch(req: EgressRequest, url: URL): RouteReply {
    const headers = Object.fromEntries(
      Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    // Credentials arrive by handle, injected by the broker. A connector that sets its own
    // credential header is rejected here, and the conformance suite also looks for it.
    if (!req.auth || req.auth.handle !== this.o.handle)
      return { status: 401, json: { error: "unauthorized" } };
    const path = url.pathname.split("/");
    for (const r of this.routes) {
      if (r.method !== req.method || r.parts.length !== path.length) continue;
      const params: Record<string, string> = {};
      const ok = r.parts.every((p, i) => {
        const seg = path[i] as string;
        if (p.startsWith(":")) {
          params[p.slice(1)] = decodeURIComponent(seg);
          return seg !== "";
        }
        return p === seg;
      });
      if (!ok) continue;
      let json: unknown;
      if (req.body !== undefined) {
        try {
          json = JSON.parse(req.body);
        } catch {
          return { status: 400, json: { error: "bad json" } };
        }
      }
      return r.handler({
        params,
        query: Object.fromEntries(url.searchParams),
        headers,
        json,
        key: headers[this.keyHeader],
      });
    }
    return { status: 404, json: { error: "no such route" } };
  }

  async fetch(req: EgressRequest, token: string): Promise<EgressResponse> {
    const url = new URL(req.url);
    const taint = { tainted: true, sources: [`web:${url.hostname}`] };
    const record = (outcome: string): void => {
      this.calls.push({
        seq: this.calls.length + 1,
        at: this.o.time.now(),
        request: req,
        token,
        outcome,
      });
    };
    // What the real broker does for a host outside the grant: a refusal, not an HTTP answer.
    if (url.hostname !== this.o.host) {
      record("host-refused");
      throw new Error("host not allowed");
    }
    if (token !== this.o.token) {
      record("bad-token");
      throw new Error("token refused");
    }

    const fault = this.nextFault();
    if (fault?.kind === "status") {
      record(`fault:${fault.status}`);
      return {
        status: fault.status,
        headers: { "content-type": "application/json", ...(fault.headers ?? {}) },
        body: fault.body ?? JSON.stringify({ error: "injected" }),
        taint,
      };
    }
    if (fault?.kind === "drop-before") {
      record("fault:drop-before");
      throw new Error("connection reset");
    }
    const reply = this.dispatch(req, url);
    if (fault?.kind === "drop-after") {
      record("fault:drop-after");
      throw new Error("connection reset");
    }
    record(String(reply.status));
    if (fault?.kind === "garbage")
      return { status: fault.status ?? 200, headers: {}, body: fault.body, taint };
    return {
      status: reply.status,
      headers: { "content-type": "application/json", ...(reply.headers ?? {}) },
      body: reply.json === undefined ? "" : JSON.stringify(reply.json),
      taint,
    };
  }
}
