/**
 * Egress broker: outbound HTTP through vaultd.
 *
 * - Host allowlist comes from the `net.fetch` grant (`constraints.hosts`). A grant with no host
 *   list allows nothing here (fail closed). It is intersected with the secret's own host binding
 *   for credentialed requests.
 * - Credentials are injected by handle at the last hop (`bearer`, `header`, `basic`), only over
 *   https, only to hosts the secret is bound to, and are dropped on any cross-origin redirect.
 *   The value never appears in a response, error, log or audit entry: response text is redacted
 *   and transport errors are replaced by fixed messages.
 * - SSRF: vaultd resolves DNS itself, rejects loopback, private, link-local (incl. the cloud
 *   metadata address), CGNAT, multicast, unspecified, reserved and IPv6 equivalents (also
 *   IPv4-mapped), then connects to the validated IP once per hop, so a name that changes its
 *   answer (DNS rebinding) cannot redirect the connection. Redirects are followed manually
 *   (max 5) and every hop repeats the allowlist, address and credential checks.
 * - Limits: response size, request size, per-request timeout.
 * - Every response is tainted `web:<host>` and the run's taint is raised inside vaultd.
 */
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import {
  EgressRequest,
  type AuditPort,
  type CapabilityClaims,
  type EgressPort,
  type EgressResponse,
  type Grant,
  type Taint,
} from "@hades/schemas";
import type { ToolCatalog } from "../catalog";
import type { RunCounters } from "../counters";
import { EgressError, VaultdError } from "../errors";
import { hostAllowed, intersectHosts, resolveGrant } from "../grants";
import { fetchTarget } from "../catalog";
import { scopeOf, type TaintReader } from "../taint";
import type { TokenVerifier } from "../tokens";
import { classifyAddress } from "./ip";
import {
  NodeHttpTransport,
  SystemDnsResolver,
  type DnsResolver,
  type HttpTransport,
  type ResolvedAddress,
} from "./transport";

/** Resolves a handle to its value at the last hop. The binding check lives with the secret. */
export interface SecretResolver {
  /** Must throw when `host` is not one the secret is bound to. */
  resolve(handle: string, host: string): Promise<string>;
  /** Hosts the secret is bound to, when known; used to intersect with the grant's hosts. */
  bindings?(handle: string): Promise<string[] | undefined>;
}

export interface EgressOptions {
  tokens: TokenVerifier;
  audit: AuditPort;
  secrets: SecretResolver;
  taint: TaintReader;
  counters: RunCounters;
  catalog: ToolCatalog;
  transport?: HttpTransport;
  dns?: DnsResolver;
  /** Default 5. */
  maxRedirects?: number;
  /** Default 5 MiB. */
  maxResponseBytes?: number;
  /** Default 1 MiB. */
  maxRequestBytes?: number;
  /** Ports requests may target. Default 80 and 443. */
  allowedPorts?: number[];
  /** Extra scrubbing applied to every string that leaves the broker (the vault's scrubber). */
  redact?: (s: string) => string;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** Headers the caller may not set: transport framing and anything credential-bearing. */
const FORBIDDEN_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "te",
  "trailer",
  "keep-alive",
  "proxy-connection",
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-forwarded-for",
  "x-forwarded-host",
  "forwarded",
]);
const HEADER_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
// eslint-disable-next-line no-control-regex -- rejecting control characters (header injection)
const BAD_HEADER_VALUE = /[\u0000-\u0008\u000a-\u001f\u007f]/;
const MAX_URL = 8192;

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

export class EgressBroker implements EgressPort {
  private readonly transport: HttpTransport;
  private readonly dns: DnsResolver;
  private readonly maxRedirects: number;
  private readonly maxResponse: number;
  private readonly maxRequest: number;
  private readonly ports: Set<number>;

  constructor(private readonly o: EgressOptions) {
    this.transport = o.transport ?? new NodeHttpTransport();
    this.dns = o.dns ?? new SystemDnsResolver();
    this.maxRedirects = o.maxRedirects ?? 5;
    this.maxResponse = o.maxResponseBytes ?? 5 * 1024 * 1024;
    this.maxRequest = o.maxRequestBytes ?? 1024 * 1024;
    this.ports = new Set(o.allowedPorts ?? [80, 443]);
  }

  /**
   * EgressPort: read-class requests (GET, HEAD) on the strength of a token alone. Anything that
   * writes must go through the gateway (`invoke net.fetch`), which adds receipts and approvals.
   */
  async fetch(req: EgressRequest, token: string): Promise<EgressResponse> {
    let claims: CapabilityClaims;
    try {
      claims = await this.o.tokens.verify(token);
    } catch (e) {
      await this.deny(undefined, e instanceof VaultdError ? e.message : "token refused");
      throw new EgressError(e instanceof VaultdError ? e.message : "token refused");
    }
    const parsed = EgressRequest.safeParse(req);
    if (!parsed.success) return this.fail(claims, "invalid request");
    const call = { tool: "net.fetch", args: parsed.data as Record<string, unknown> };
    const cls = this.o.catalog.classify(call);
    if (cls !== "read") return this.fail(claims, "write requests must go through the gateway");
    if (!resolveGrant(claims.grants, "net.fetch", cls))
      return this.fail(claims, "net.fetch is not granted");
    // One grant must allow the host and have room under its own cap (F8).
    // When none allows the host, the first grant still runs the request and `execute` refuses it
    // with its own reason.
    const eff =
      resolveGrant(claims.grants, "net.fetch", cls, fetchTarget(parsed.data) ?? {}) ??
      (resolveGrant(claims.grants, "net.fetch", cls) as NonNullable<
        ReturnType<typeof resolveGrant>
      >);
    const total =
      claims.budget.maxToolCalls !== undefined
        ? [{ name: "#total", max: claims.budget.maxToolCalls }]
        : [];
    for (const g of eff.candidates) {
      const take = await this.o.counters.take(claims.sub, callLimits([g], "net.fetch", cls), total);
      if (take.ok) return this.execute(parsed.data, { claims, constraints: { ...g.constraints } });
    }
    return this.fail(claims, "call cap reached");
  }

  private async fail(claims: CapabilityClaims, reason: string): Promise<never> {
    await this.deny(claims.sub, reason);
    throw new EgressError(reason);
  }

  private async deny(runId: string | undefined, reason: string): Promise<void> {
    await this.o.audit.append({
      actor: "vaultd",
      action: "egress.denied",
      ...(runId ? { subject: runId } : {}),
      data: { reason },
    });
  }

  /** Policy has already allowed the call; this enforces hosts, addresses, credentials, limits. */
  async execute(
    input: unknown,
    ctx: { claims: CapabilityClaims; constraints: Grant["constraints"]; receiptId?: string },
  ): Promise<EgressResponse> {
    const { claims } = ctx;
    const secrets: string[] = [];
    try {
      return await this.run(input, ctx, secrets);
    } catch (e) {
      const reason = e instanceof EgressError ? e.message : "request failed";
      await this.deny(claims.sub, this.scrub(reason, secrets));
      throw new EgressError(this.scrub(reason, secrets));
    }
  }

  private scrub(s: string, secrets: string[]): string {
    return this.o.redact ? this.o.redact(redactAll(s, secrets)) : redactAll(s, secrets);
  }

  private checkUrl(raw: string): URL {
    if (raw.length > MAX_URL) throw new EgressError("url too long");
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw new EgressError("invalid url");
    }
    if (u.protocol !== "https:" && u.protocol !== "http:")
      throw new EgressError("scheme not allowed");
    if (u.username !== "" || u.password !== "")
      throw new EgressError("credentials in url are not allowed");
    if (u.hostname === "") throw new EgressError("invalid url");
    const port = u.port === "" ? (u.protocol === "https:" ? 443 : 80) : Number(u.port);
    if (!this.ports.has(port)) throw new EgressError("port not allowed");
    return u;
  }

  private async resolveValid(host: string): Promise<ResolvedAddress[]> {
    const bare = host.replace(/^\[|\]$/g, "");
    const lit = isIP(bare);
    let addrs: ResolvedAddress[];
    if (lit) {
      addrs = [{ address: bare, family: lit === 6 ? 6 : 4 }];
    } else {
      try {
        addrs = await this.dns.resolve(bare);
      } catch {
        throw new EgressError("dns resolution failed");
      }
    }
    if (addrs.length === 0) throw new EgressError("dns resolution failed");
    // Every answer must be acceptable: a mixed answer is a rebinding attempt, not a lucky draw.
    for (const a of addrs) {
      const v = classifyAddress(a.address);
      if (!v.ok) throw new EgressError(`address not allowed (${v.reason})`);
    }
    return addrs;
  }

  private async run(
    input: unknown,
    ctx: { claims: CapabilityClaims; constraints: Grant["constraints"]; receiptId?: string },
    secrets: string[],
  ): Promise<EgressResponse> {
    const { claims } = ctx;
    const parsed = EgressRequest.safeParse(input);
    if (!parsed.success) throw new EgressError("invalid request");
    const req = parsed.data;
    const allow = ctx.constraints.hosts;
    if (!allow || allow.length === 0) throw new EgressError("grant has no host allowlist");
    if (req.body !== undefined && Buffer.byteLength(req.body) > this.maxRequest) {
      throw new EgressError("request body too large");
    }
    const callerHeaders = this.callerHeaders(
      req.headers,
      req.auth?.scheme === "header" ? req.auth.header : undefined,
    );

    let current = this.checkUrl(req.url);
    const origin = { protocol: current.protocol, host: current.host };
    if (req.auth && current.protocol !== "https:") {
      throw new EgressError("credentials are only sent over https");
    }

    // Credential: resolved once for the first host; dropped for good on any cross-origin hop.
    let credential: { headers: Record<string, string> } | undefined;
    if (req.auth) {
      const host = current.hostname;
      let bound: string[] | undefined;
      try {
        bound = await this.o.secrets.bindings?.(req.auth.handle);
      } catch {
        throw new EgressError("credential unavailable");
      }
      if (this.o.secrets.bindings) {
        if (!bound || bound.length === 0)
          throw new EgressError("credential is not bound to any host");
        // The credential may go only where both the grant and the secret's binding agree.
        let both: string[];
        try {
          both = intersectHosts(allow, bound);
        } catch {
          throw new EgressError("credential host binding is invalid");
        }
        if (!hostAllowed(both, host)) throw new EgressError("credential is not bound to this host");
      }
      let value: string;
      try {
        value = await this.o.secrets.resolve(req.auth.handle, host);
      } catch {
        throw new EgressError("credential unavailable for this host");
      }
      if (typeof value !== "string" || value.length === 0 || BAD_HEADER_VALUE.test(value)) {
        throw new EgressError("credential has an unusable form");
      }
      credential = { headers: this.credentialHeaders(req.auth, value, secrets) };
    }

    let method: string = req.method;
    let body = req.body;
    const visited: string[] = [];
    let hops = 0;
    const deadline = Date.now() + req.timeoutMs;

    for (;;) {
      const host = current.hostname;
      if (!hostAllowed(allow, host)) throw new EgressError(`host not allowed: ${safeHost(host)}`);
      if (!visited.includes(host)) visited.push(host);
      const addrs = await this.resolveValid(host);

      const headers: Record<string, string> = {
        "user-agent": "hades-vault",
        "accept-encoding": "identity",
        ...callerHeaders,
        host: current.host,
        ...(credential ? credential.headers : {}),
      };
      if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body));

      let res: Awaited<ReturnType<HttpTransport["request"]>> | undefined;
      let lastErr: unknown;
      for (const a of addrs) {
        const left = deadline - Date.now();
        if (left <= 0) throw new EgressError("request timed out");
        try {
          res = await this.transport.request({
            method,
            url: current,
            address: a.address,
            family: a.family,
            headers,
            ...(body !== undefined ? { body } : {}),
            timeoutMs: left,
            maxBytes: this.maxResponse,
          });
          break;
        } catch (e) {
          lastErr = e;
          if (
            e instanceof EgressError &&
            (e.message === "response too large" || e.message === "request timed out")
          )
            throw e;
        }
      }
      if (!res) {
        // Raw transport errors may echo request details; only fixed messages leave here.
        throw lastErr instanceof EgressError
          ? new EgressError(lastErr.message)
          : new EgressError("connection failed");
      }

      // Defence in depth: the transport enforces the cap while reading; a fake or buggy one is checked here.
      if (res.body.length > this.maxResponse) throw new EgressError("response too large");
      const loc = res.headers["location"];
      if (REDIRECTS.has(res.status) && loc !== undefined) {
        if (hops >= this.maxRedirects) throw new EgressError("too many redirects");
        let next: URL;
        try {
          next = this.checkUrl(new URL(loc, current).toString());
        } catch (e) {
          throw e instanceof EgressError ? e : new EgressError("invalid redirect");
        }
        const sameOrigin = next.protocol === origin.protocol && next.host === origin.host;
        if (!sameOrigin) credential = undefined;
        if (
          res.status === 303 ||
          ((res.status === 301 || res.status === 302) && method !== "GET" && method !== "HEAD")
        ) {
          method = method === "HEAD" ? "HEAD" : "GET";
          body = undefined;
        } else if (body !== undefined && !sameOrigin) {
          throw new EgressError("cross-origin redirect refused for a request with a body");
        }
        current = next;
        hops += 1;
        continue;
      }

      const taint: Taint = { tainted: true, sources: visited.map((h) => `web:${safeHost(h)}`) };
      await this.o.taint.observe(scopeOf(claims), taint);
      const text = new TextDecoder("utf-8").decode(res.body);
      const outHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) outHeaders[k] = this.scrub(v, secrets);
      const out: EgressResponse = {
        status: res.status,
        headers: outHeaders,
        body: this.scrub(text, secrets),
        taint,
      };
      // No URL, query, header or body goes into the audit log: only the host, a hash and sizes.
      await this.o.audit.append({
        actor: "vaultd",
        action: "egress.fetch",
        subject: claims.sub,
        data: {
          host: safeHost(host),
          hosts: visited.map(safeHost),
          method: req.method,
          status: res.status,
          ...(ctx.receiptId ? { receiptId: ctx.receiptId } : {}),
          bytes: res.body.length,
          hops,
          urlHash: sha(req.url),
          ...(req.auth
            ? { credential: req.auth.handle, credentialSent: credential !== undefined }
            : {}),
        },
      });
      return out;
    }
  }

  private callerHeaders(
    h: Record<string, string>,
    authHeader: string | undefined,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    const auth = authHeader?.toLowerCase();
    let n = 0;
    for (const [k, v] of Object.entries(h)) {
      const name = k.toLowerCase();
      if (!HEADER_NAME.test(name) || FORBIDDEN_HEADERS.has(name) || name === auth) {
        throw new EgressError(
          `header not allowed: ${HEADER_NAME.test(name) ? name : "invalid name"}`,
        );
      }
      if (typeof v !== "string" || v.length > 4096 || BAD_HEADER_VALUE.test(v))
        throw new EgressError("invalid header value");
      if (++n > 50) throw new EgressError("too many headers");
      out[name] = v;
    }
    return out;
  }

  private credentialHeaders(
    auth: NonNullable<EgressRequest["auth"]>,
    value: string,
    secrets: string[],
  ): Record<string, string> {
    const b64 = (s: string): string => Buffer.from(s).toString("base64");
    const track = (...vals: string[]): void => {
      for (const v of vals) if (v.length >= 4) secrets.push(v);
    };
    track(value, b64(value), encodeURIComponent(value), b64(value).replace(/=+$/, ""));
    switch (auth.scheme) {
      case "bearer":
        return { authorization: `Bearer ${value}` };
      case "header": {
        const name = (auth.header ?? "").toLowerCase();
        if (!HEADER_NAME.test(name) || FORBIDDEN_HEADERS.has(name))
          throw new EgressError("invalid credential header");
        return { [name]: value };
      }
      case "basic": {
        if (!value.includes(":")) throw new EgressError("basic credential must be user:password");
        const [user, ...rest] = value.split(":");
        track(user ?? "", rest.join(":"), b64(value));
        return { authorization: `Basic ${b64(value)}` };
      }
    }
  }
}

/** Counter alternatives for the grants that match a call (union semantics, see RunCounters). */
export function callLimits(
  grants: Grant[],
  tool: string,
  cls: string,
): Array<{ name: string; max?: number }> {
  const out: Array<{ name: string; max?: number }> = [];
  for (const g of grants) {
    if (!g.classes.includes(cls as Grant["classes"][number])) continue;
    if (!resolveGrant([g], tool, cls as Grant["classes"][number])) continue;
    out.push({
      name: `grant:${g.tool}:${g.classes.join(",")}:${JSON.stringify(g.constraints)}`,
      ...(g.constraints.maxCallsPerRun !== undefined ? { max: g.constraints.maxCallsPerRun } : {}),
    });
  }
  return out;
}

const safeHost = (h: string): string => h.replace(/[^a-z0-9.:[\]-]/gi, "?").slice(0, 100);

function redactAll(text: string, secrets: string[]): string {
  let out = text;
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) {
    if (s.length >= 4) out = out.split(s).join("[REDACTED]");
  }
  // A host that holds the credential can hand it back in pieces, one per response. No single
  // response then contains the whole value, so also remove any run of the value's characters.
  for (const s of secrets) out = redactFragments(out, s);
  return out;
}

/** Shortest piece of an injected credential that is removed from a response on its own. */
const FRAGMENT = 8;

/**
 * Replaces every stretch of `text` that overlaps `secret` by at least `FRAGMENT` consecutive
 * characters. Linear in the text length. Secrets shorter than two fragments are only matched whole
 * (a shorter window would redact ordinary words).
 */
function redactFragments(text: string, secret: string): string {
  if (secret.length < FRAGMENT * 2 || text.length < FRAGMENT) return text;
  const grams = new Set<string>();
  for (let i = 0; i + FRAGMENT <= secret.length; i++) grams.add(secret.slice(i, i + FRAGMENT));
  const hit = new Uint8Array(text.length);
  let any = false;
  for (let i = 0; i + FRAGMENT <= text.length; i++) {
    if (grams.has(text.slice(i, i + FRAGMENT))) {
      hit.fill(1, i, i + FRAGMENT);
      any = true;
    }
  }
  if (!any) return text;
  let out = "";
  for (let i = 0; i < text.length;) {
    if (hit[i]) {
      while (i < text.length && hit[i]) i++;
      out += "[REDACTED]";
    } else out += text[i++];
  }
  return out;
}
