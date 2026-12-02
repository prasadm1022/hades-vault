/**
 * Clients for vaultd's API. This module is what the agent runtime process loads: it holds an
 * endpoint (a socket path, or a loopback port and bearer secret) and nothing else. It imports no
 * key-holding code (tokens, receipts, step-up, the vault); `test/isolation.test.ts` checks the
 * import graph. Capability tokens it handles are opaque strings it cannot mint or alter.
 *
 * `VaultClient` implements the five ports and is the runtime-facing client. `ConsoleClient`
 * talks to the separate console listener and can decide cards; the runtime is never given one.
 * Replies are validated with zod before they are returned, and errors come back as the same
 * classes vaultd throws in process (`TokenError`, `ApprovalError`, ...), so callers do not care
 * which side of a socket they are on.
 */
import http from "node:http";
import type {
  ApprovalPort,
  AuditPort,
  AuthDecision,
  EgressPort,
  GatewayPort,
  TokenIssuerPort,
} from "@hades/schemas";
import { z } from "zod";
import { ApprovalError } from "../errors";
import {
  ApiError,
  ApprovalCard,
  AuditEntry,
  AuthDecisionSchema,
  DigestSchema,
  EgressResponse,
  IssueResultSchema,
  KillStateSchema,
  MAX_RESPONSE_BYTES,
  NullableCard,
  ToolOutcome,
  errorFromWire,
  ISSUER_HEADER,
  isIssuerRoute,
  routePath,
  WireErrorSchema,
  type Audience,
  type Endpoint,
} from "./protocol";
import type { ConsoleApi, VaultPorts } from "./types";

export interface ClientOptions {
  /** Per request. Default 330 s: just over the longest egress call (300 s). */
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
}

const Null = z.null();
const Cards = z.array(ApprovalCard);

const Envelope = z.union([
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error: WireErrorSchema }),
]);

class HttpApi {
  private readonly agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
  private readonly timeoutMs: number;
  private readonly maxResponse: number;

  constructor(
    private readonly endpoint: Endpoint,
    private readonly audience: Audience,
    opts: ClientOptions,
  ) {
    this.timeoutMs = opts.requestTimeoutMs ?? 330_000;
    this.maxResponse = opts.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  }

  /** Drops idle connections. Calls in flight finish or fail on their own. */
  close(): void {
    this.agent.destroy();
  }

  protected async call<T>(
    route: string,
    params: unknown,
    schema: z.ZodType<T>,
    opts: { signal?: AbortSignal } = {},
  ): Promise<T> {
    let body: string;
    try {
      body = JSON.stringify(params);
    } catch {
      throw new ApiError("bad-request", "request cannot be serialised");
    }
    const ep = this.endpoint;
    const reply = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request({
        ...(ep.kind === "unix" ? { socketPath: ep.path } : { host: ep.host, port: ep.port }),
        method: "POST",
        path: routePath(this.audience, route),
        agent: this.agent,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          ...(ep.kind === "tcp" ? { authorization: `Bearer ${ep.secret}` } : {}),
          // Only the routes that issue or revoke authority carry the issuer credential.
          ...(this.audience === "runtime" && ep.issuerSecret && isIssuerRoute(route)
            ? { [ISSUER_HEADER]: ep.issuerSecret }
            : {}),
        },
      });
      let done = false;
      const finish = (f: () => void): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        f();
      };
      const onAbort = (): void => {
        req.destroy();
        finish(() => reject(new ApiError("aborted", "request aborted")));
      };
      const timer = setTimeout(() => {
        req.destroy();
        finish(() => reject(new ApiError("timeout", "vaultd did not answer in time")));
      }, this.timeoutMs);
      timer.unref?.();
      if (opts.signal?.aborted) return onAbort();
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      req.on("error", () =>
        // Fixed text: a socket error can name paths or addresses.
        finish(() => reject(new ApiError("unavailable", "vaultd is not reachable"))),
      );
      req.on("response", (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > this.maxResponse) {
            res.destroy();
            finish(() => reject(new ApiError("too-large", "reply is too large")));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () =>
          finish(() =>
            resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
          ),
        );
        res.on("error", () =>
          finish(() => reject(new ApiError("unavailable", "vaultd is not reachable"))),
        );
      });
      req.end(body);
    });

    let json: unknown;
    try {
      json = JSON.parse(reply.text);
    } catch {
      throw new ApiError("bad-reply", "vaultd sent a reply that is not JSON");
    }
    const env = Envelope.safeParse(json);
    if (!env.success) throw new ApiError("bad-reply", "vaultd sent an unexpected reply");
    if (!env.data.ok) throw errorFromWire(env.data.error);
    const result = schema.safeParse(env.data.result);
    if (!result.success) throw new ApiError("bad-reply", "vaultd sent an unexpected reply");
    return result.data;
  }

  /** `approvals/wait`, looped: the server holds each call for a while, then answers pending. */
  protected async waitFor(id: string, opts?: { signal?: AbortSignal }): Promise<ApprovalCard> {
    for (;;) {
      if (opts?.signal?.aborted) throw new ApprovalError("wait aborted");
      let card: ApprovalCard;
      try {
        card = await this.call("approvals/wait", { id }, ApprovalCard, {
          ...(opts?.signal ? { signal: opts.signal } : {}),
        });
      } catch (e) {
        if (opts?.signal?.aborted) throw new ApprovalError("wait aborted");
        throw e;
      }
      if (card.status !== "pending") return card;
    }
  }
}

/** The runtime-facing client: audit, approvals (no deciding), tokens, gateway and egress. */
export class VaultClient
  extends HttpApi
  implements AuditPort, ApprovalPort, TokenIssuerPort, GatewayPort, EgressPort
{
  /** The same calls grouped by port, for wiring (`ports.gateway` goes to the agent loop). */
  readonly ports: VaultPorts;

  constructor(endpoint: Endpoint, opts: ClientOptions = {}) {
    super(endpoint, "runtime", opts);
    this.ports = {
      audit: { append: (e) => this.append(e) },
      approvals: {
        request: (c) => this.request(c),
        get: (id) => this.get(id),
        list: (f) => this.list(f),
        wait: (id, o) => this.wait(id, o),
        redeem: (c, t, a) => this.redeem(c, t, a),
      },
      tokens: {
        issue: (r) => this.issue(r),
        revoke: (j) => this.revoke(j),
        killAll: (r) => this.killAll(r),
      },
      gateway: {
        invoke: (c, t) => this.invoke(c, t),
        authorize: (c, t) => this.authorize(c, t),
        report: (c, t, r) => this.report(c, t, r),
      },
      egress: { fetch: (r, t) => this.fetch(r, t) },
    };
  }

  // AuditPort
  append: AuditPort["append"] = (entry) => this.call("audit/append", { entry }, AuditEntry);

  // ApprovalPort
  request: ApprovalPort["request"] = (card) =>
    this.call("approvals/request", { card }, ApprovalCard);
  get: ApprovalPort["get"] = async (id) =>
    (await this.call("approvals/get", { id }, NullableCard)) ?? undefined;
  list: ApprovalPort["list"] = (filter) =>
    this.call("approvals/list", filter?.status ? { status: filter.status } : {}, Cards);
  wait: ApprovalPort["wait"] = (id, opts) => this.waitFor(id, opts);
  /** Redeeming is the gateway's job inside vaultd; there is no route for it. */
  redeem: ApprovalPort["redeem"] = () =>
    Promise.reject(new ApprovalError("redeem is internal to the gateway"));

  // TokenIssuerPort
  issue: TokenIssuerPort["issue"] = (req) => this.call("tokens/issue", { req }, IssueResultSchema);
  revoke: TokenIssuerPort["revoke"] = async (jti) => {
    await this.call("tokens/revoke", { jti }, Null);
  };
  killAll: TokenIssuerPort["killAll"] = async (reason) => {
    await this.call("tokens/kill-all", { reason }, Null);
  };

  // GatewayPort
  invoke: GatewayPort["invoke"] = (call, token) =>
    this.call("gateway/invoke", { call, token }, ToolOutcome);
  authorize: GatewayPort["authorize"] = (call, token) =>
    this.call("gateway/authorize", { call, token }, AuthDecisionSchema) as Promise<AuthDecision>;
  report: GatewayPort["report"] = async (call, token, result) => {
    await this.call("gateway/report", { call, token, result }, Null);
  };

  // EgressPort
  fetch: EgressPort["fetch"] = (req, token) =>
    this.call("egress/fetch", { req, token }, EgressResponse);
}

/** The console-facing client: deciding, clearing taint, kill switch. Never given to the runtime. */
export class ConsoleClient extends HttpApi implements ConsoleApi {
  constructor(endpoint: Endpoint, opts: ClientOptions = {}) {
    super(endpoint, "console", opts);
  }

  get: ConsoleApi["get"] = async (id) =>
    (await this.call("approvals/get", { id }, NullableCard)) ?? undefined;
  list: ConsoleApi["list"] = (filter) =>
    this.call("approvals/list", filter?.status ? { status: filter.status } : {}, Cards);
  wait: ConsoleApi["wait"] = (id, opts) => this.waitFor(id, opts);
  digest: ConsoleApi["digest"] = () => this.call("approvals/digest", {}, DigestSchema);
  decide: ConsoleApi["decide"] = (cardId, input) =>
    this.call(
      "approvals/decide",
      { cardId, decision: input.decision, by: input.by, stepUp: input.stepUp },
      ApprovalCard,
    );
  clearTaint: ConsoleApi["clearTaint"] = async (runId, by, stepUp) => {
    await this.call("taint/clear", { runId, by, stepUp }, Null);
  };
  killState: ConsoleApi["killState"] = () => this.call("kill/state", {}, KillStateSchema);
  killAll: ConsoleApi["killAll"] = async (reason) => {
    await this.call("kill/all", { reason }, Null);
  };
  resetKill: ConsoleApi["resetKill"] = async (by, stepUp) => {
    await this.call("kill/reset", { by, stepUp }, Null);
  };
}
