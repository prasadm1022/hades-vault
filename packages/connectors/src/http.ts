/**
 * The only way a connector reaches a network: the egress port. This file never imports a network
 * module and never calls `fetch`; it builds an `EgressRequest` and hands it over. vaultd's broker
 * applies the host allowlist, blocks private addresses, and injects the credential by handle at the
 * last hop, so this code holds a handle and never a value.
 */
import { z } from "zod";
import {
  EgressRequest,
  EgressResponse,
  SecretHandle,
  type EgressPort,
  type Taint,
} from "@hades/schemas";
import { isValidIdempotencyKey } from "./connector";
import { realDeps, throwIfAborted, type ConnectorDeps } from "./deps";
import { ConnectorError, isConnectorError, type ConnectorErrorCode } from "./errors";
import { RateLimiter, type RateLimit } from "./rate-limit";
import { RETRYABLE_STATUSES, RetryPolicy, backoffDelay, parseRetryAfter } from "./retry";

/** How the service is told who we are. A handle names a stored secret; it is not the secret. */
export const HttpAuth = z.object({
  handle: SecretHandle,
  scheme: z.enum(["bearer", "header", "basic"]),
  header: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,64}$/)
    .optional(),
});
export type HttpAuth = z.infer<typeof HttpAuth>;

/** Headers a connector may never set: credentials travel only by handle. */
const CREDENTIAL_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-access-token",
]);

const PATH_RE = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/;

export interface HttpClientOptions {
  egress: EgressPort;
  /** `https://api.example.com/v1`. No credentials, query or fragment in it. */
  baseUrl: string;
  /** Exact host names the client may reach; the base URL's host must be one of them. */
  hosts: readonly string[];
  auth?: HttpAuth;
  retry?: Partial<RetryPolicy>;
  rateLimit: RateLimit;
  idempotencyHeader?: string;
  deps?: ConnectorDeps;
  maxResponseBytes?: number;
  timeoutMs?: number;
}

export interface HttpRequest {
  method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Starts with `/`, appended to the base URL. */
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  /** JSON body. */
  body?: unknown;
  /** Required for every method that is not GET or HEAD. Reused on every retry. */
  idempotencyKey?: string;
  /** Non-credential headers only. */
  headers?: Record<string, string>;
}

export interface HttpResult {
  status: number;
  headers: Record<string, string>;
  /** Parsed body; `undefined` for an empty one. */
  json: unknown;
  taint: Taint;
  attempts: number;
}

const lowerKeys = (h: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

function statusCode(status: number): ConnectorErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not-found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate-limited";
  if (status >= 500 || status === 408 || status === 425) return "upstream-error";
  return "invalid-request";
}

export class EgressHttp {
  private readonly base: URL;
  private readonly hosts: Set<string>;
  private readonly retry: RetryPolicy;
  private readonly limiter: RateLimiter;
  private readonly deps: ConnectorDeps;
  private readonly idempotencyHeader: string;

  constructor(private readonly o: HttpClientOptions) {
    let base: URL;
    try {
      base = new URL(o.baseUrl);
    } catch {
      throw new ConnectorError("invalid-config", {}, "baseUrl is not a URL");
    }
    if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash)
      throw new ConnectorError("invalid-config", {}, "baseUrl must be a plain https URL");
    this.hosts = new Set(o.hosts.map((h) => h.toLowerCase()));
    if (!this.hosts.has(base.hostname.toLowerCase()))
      throw new ConnectorError("host-not-allowed", {}, "baseUrl host is not in the allowed hosts");
    this.base = base;
    const retry = RetryPolicy.safeParse(o.retry ?? {});
    if (!retry.success) throw new ConnectorError("invalid-config", {}, "retry policy");
    this.retry = retry.data;
    if (o.auth) HttpAuth.parse(o.auth);
    this.deps = o.deps ?? realDeps;
    this.limiter = new RateLimiter(o.rateLimit, this.deps);
    this.idempotencyHeader = (o.idempotencyHeader ?? "Idempotency-Key").toLowerCase();
  }

  private url(path: string, query?: HttpRequest["query"]): string {
    if (!PATH_RE.test(path) || path.split("/").includes("..") || path.includes("//"))
      throw new ConnectorError("invalid-input", {}, "path");
    const basePath = this.base.pathname.replace(/\/+$/, "");
    const u = new URL(`${this.base.origin}${basePath}${path}`);
    if (u.origin !== this.base.origin || !this.hosts.has(u.hostname.toLowerCase()))
      throw new ConnectorError("host-not-allowed");
    for (const k of Object.keys(query ?? {}).sort()) {
      const v = query?.[k];
      if (v !== undefined) u.searchParams.set(k, String(v));
    }
    return u.toString();
  }

  async request(
    req: HttpRequest,
    ctx: { token: string; signal?: AbortSignal },
  ): Promise<HttpResult> {
    const safe = req.method === "GET" || req.method === "HEAD";
    if (!safe && !isValidIdempotencyKey(req.idempotencyKey))
      throw new ConnectorError("idempotency-key-required");
    const headers: Record<string, string> = { accept: "application/json" };
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      const name = k.toLowerCase();
      if (CREDENTIAL_HEADERS.has(name) || name === this.idempotencyHeader)
        throw new ConnectorError(
          "invalid-config",
          {},
          "credential and idempotency headers are set by the SDK",
        );
      headers[name] = v;
    }
    if (req.body !== undefined) headers["content-type"] = "application/json";
    if (!safe && req.idempotencyKey) headers[this.idempotencyHeader] = req.idempotencyKey;

    const egressReq = EgressRequest.parse({
      method: req.method,
      url: this.url(req.path, req.query),
      headers,
      ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
      ...(this.o.auth ? { auth: this.o.auth } : {}),
      timeoutMs: this.o.timeoutMs ?? 30_000,
    });
    const maxBytes = this.o.maxResponseBytes ?? 1_048_576;

    for (let attempt = 1; ; attempt++) {
      throwIfAborted(ctx.signal);
      await this.limiter.acquire(ctx.signal);

      let status = 0;
      let res: EgressResponse | undefined;
      try {
        const raw = await this.o.egress.fetch(egressReq, ctx.token);
        const parsed = EgressResponse.safeParse(raw);
        if (!parsed.success) throw new ConnectorError("bad-response");
        res = parsed.data;
        status = res.status;
      } catch (e) {
        if (isConnectorError(e)) throw e;
        throwIfAborted(ctx.signal);
        // A transport failure: the request may or may not have been processed. The same
        // idempotency key on the retry is what makes trying again safe.
      }

      if (res && status >= 200 && status < 300) {
        if (Buffer.byteLength(res.body) > maxBytes) throw new ConnectorError("too-large");
        let json: unknown;
        if (res.body.trim() !== "") {
          try {
            json = JSON.parse(res.body);
          } catch {
            throw new ConnectorError("bad-response", { status });
          }
        }
        return {
          status,
          headers: lowerKeys(res.headers),
          json,
          taint: res.taint,
          attempts: attempt,
        };
      }

      const retryable = res === undefined || RETRYABLE_STATUSES.includes(status);
      const code: ConnectorErrorCode = res === undefined ? "network" : statusCode(status);
      if (!retryable) throw new ConnectorError(code, { status, attempts: attempt });

      const retryAfter =
        res && (status === 429 || status === 503)
          ? parseRetryAfter(lowerKeys(res.headers)["retry-after"], this.deps.now())
          : undefined;
      if (retryAfter !== undefined && retryAfter > this.retry.maxRetryAfterMs)
        throw new ConnectorError(code, { status, attempts: attempt, retryAfterMs: retryAfter });
      if (attempt >= this.retry.maxAttempts)
        throw new ConnectorError(code, {
          ...(res ? { status } : {}),
          attempts: attempt,
          ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}),
        });
      const wait = Math.max(backoffDelay(attempt, this.retry, this.deps.random), retryAfter ?? 0);
      await this.deps.sleep(wait, ctx.signal, "backoff");
    }
  }
}
