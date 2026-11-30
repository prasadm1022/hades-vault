/**
 * The conformance kit: what every connector must do, as cases a connector's own test file runs.
 *
 *   for (const c of conformanceCases(harness)) it(c.name, c.run);
 *
 * Each case builds a fresh subject (a connector wired to a backend, a fake clock and a fixed
 * jitter), so cases cannot affect each other and nothing waits in real time. Core cases apply to
 * every connector. HTTP cases apply to a connector whose backend sits behind the egress port; they
 * check credentials by handle, the network boundary, backoff, `Retry-After`, rate limiting,
 * idempotency across retries, and refusal of answers the connector cannot understand.
 */
import { canonicalJson } from "@hades/schemas";
import type { ConnectorDeps } from "../deps";
import { ConnectorError, isConnectorError, type ConnectorErrorCode } from "../errors";
import { paginate } from "../pagination";
import { backoffDelay } from "../retry";
import { manifestProblems, type Connector, type OperationDef } from "../types";
import type { Fault, SandboxCall } from "./sandbox";
import { FakeTime } from "./time";

export interface ConformanceEnv {
  time: FakeTime;
  /** Pass these to the connector: the clock and sleep are fake and `random()` is always 1. */
  deps: ConnectorDeps;
  /** The capability token the connector must hand to the egress port. */
  token: string;
}

/** The control surface the HTTP cases need. `MockSandbox` provides it. */
export interface HttpBackend {
  readonly calls: readonly SandboxCall[];
  readonly handle: string;
  readonly token: string;
  readonly hosts: readonly string[];
  failNext(fault: Fault, times?: number): unknown;
  clearFaults(): void;
}

export interface ConformanceSubject {
  connector: Connector;
  /** One valid input per operation. Writes must be inputs the backend accepts. */
  samples: Record<string, unknown>;
  /** Inputs that must be refused before any effect. Default: null, a string, a number, an array. */
  invalid?: Record<string, unknown[]>;
  /** How many times `operation` has taken effect on the backend (a replay is not an effect). */
  effects(operation: string): number | Promise<number>;
  /** Present when the backend is a service behind the egress port. */
  http?: HttpBackend;
  /** A listing operation, which takes `{cursor, limit}` and returns `{items, next?}`. */
  list?: {
    operation: string;
    input?: Record<string, unknown>;
    pageSize: number;
    /** The ids the backend holds, in listing order. */
    ids(): string[] | Promise<string[]>;
    idOf(item: unknown): string;
  };
}

export interface ConformanceHarness {
  name: string;
  create(env: ConformanceEnv): ConformanceSubject | Promise<ConformanceSubject>;
}

export type CaseResult = void | { skipped: string };
export interface ConformanceCase {
  name: string;
  group: "core" | "http";
  run(): Promise<CaseResult>;
}

export class ConformanceFailure extends Error {
  override readonly name = "ConformanceFailure";
}
function check(cond: unknown, message: string): asserts cond {
  if (!cond) throw new ConformanceFailure(message);
}

const CREDENTIAL_HEADERS = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-access-token",
];
const CREDENTIAL_QUERY =
  /(token|secret|passw|api[-_]?key|access[-_]?key|auth|credential|signature)/i;

async function expectError(
  p: Promise<unknown>,
  codes: ConnectorErrorCode | ConnectorErrorCode[],
  what: string,
): Promise<ConnectorError> {
  const want = Array.isArray(codes) ? codes : [codes];
  try {
    await p;
  } catch (e) {
    check(isConnectorError(e), `${what}: threw something that is not a ConnectorError`);
    check(want.includes(e.code), `${what}: expected ${want.join(" or ")}, got ${e.code}`);
    return e;
  }
  throw new ConformanceFailure(`${what}: expected ${want.join(" or ")}, but the call succeeded`);
}

const opsOf = (s: ConformanceSubject, kind?: "read" | "write"): [string, OperationDef][] =>
  Object.entries(s.connector.manifest.operations).filter(
    ([, d]) => kind === undefined || d.kind === kind,
  );

let keyCounter = 0;
const newKey = (): string => `conformance-key-${++keyCounter}`;

async function totalEffects(s: ConformanceSubject): Promise<number> {
  let n = 0;
  for (const [op] of opsOf(s, "write")) n += await s.effects(op);
  return n;
}
const callsSoFar = (s: ConformanceSubject): number => s.http?.calls.length ?? 0;

/** Block the ways code can reach a network without the egress port while `fn` runs. */
async function withTripwire<T>(fn: () => Promise<T>): Promise<{ value: T; trips: string[] }> {
  const trips: string[] = [];
  // Loaded here, not at the top, so importing the kit costs nothing.
  const net = await import("node:net");
  const g = globalThis as { fetch?: unknown };
  const proto = net.Socket.prototype as unknown as { connect: unknown };
  const realFetch = g.fetch;
  const realConnect = proto.connect;
  g.fetch = () => {
    trips.push("global fetch");
    throw new Error("blocked by the conformance suite");
  };
  proto.connect = () => {
    trips.push("net.Socket.connect");
    throw new Error("blocked by the conformance suite");
  };
  try {
    return { value: await fn(), trips };
  } finally {
    g.fetch = realFetch;
    proto.connect = realConnect;
  }
}

type Build = () => Promise<{ s: ConformanceSubject; env: ConformanceEnv }>;
type Body = (s: ConformanceSubject, env: ConformanceEnv) => Promise<CaseResult>;

export function conformanceCases(h: ConformanceHarness): ConformanceCase[] {
  const build: Build = async () => {
    const time = new FakeTime();
    const env: ConformanceEnv = { time, deps: time.deps(() => 1), token: "tok_conformance_1" };
    return { s: await h.create(env), env };
  };
  const cases: ConformanceCase[] = [];
  const core = (name: string, body: Body): void => {
    cases.push({
      name,
      group: "core",
      run: async () => {
        const { s, env } = await build();
        return body(s, env);
      },
    });
  };
  const http = (
    name: string,
    body: (
      s: ConformanceSubject & { http: HttpBackend },
      env: ConformanceEnv,
    ) => Promise<CaseResult>,
  ): void => {
    cases.push({
      name,
      group: "http",
      run: async () => {
        const { s, env } = await build();
        if (!s.http) return { skipped: "the backend is not behind the egress port" };
        return body(s as ConformanceSubject & { http: HttpBackend }, env);
      },
    });
  };
  const ctx = (
    env: ConformanceEnv,
    over: { idempotencyKey?: string; signal?: AbortSignal } = {},
  ) => ({
    token: env.token,
    ...over,
  });
  /** A call that works for any operation: a key for writes, none for reads. */
  const callOp = (
    s: ConformanceSubject,
    env: ConformanceEnv,
    op: string,
    over: { idempotencyKey?: string; signal?: AbortSignal } = {},
  ) => {
    const kind = s.connector.manifest.operations[op]?.kind;
    return s.connector.call(
      op,
      s.samples[op],
      ctx(env, { ...(kind === "write" ? { idempotencyKey: newKey() } : {}), ...over }),
    );
  };
  const firstOp = (s: ConformanceSubject, kind: "read" | "write"): string | undefined =>
    opsOf(s, kind).find(([op]) => op in s.samples)?.[0];

  // ------------------------------------------------------------------ core

  core("the manifest is valid and every operation has a sample", async (s) => {
    const m = s.connector.manifest;
    const problems = manifestProblems(m);
    check(problems.length === 0, `manifest: ${problems.join("; ")}`);
    for (const [op] of opsOf(s)) check(op in s.samples, `no sample input for ${op}`);
    if (s.http)
      check(m.hosts.length > 0, "a connector behind the egress port must declare its hosts");
  });

  core("unknown operations are refused", async (s, env) => {
    for (const op of ["no.such.op", "__proto__", "constructor", "toString", "hasOwnProperty", ""])
      await expectError(
        s.connector.call(op, {}, ctx(env, { idempotencyKey: newKey() })),
        "unknown-operation",
        `operation "${op}"`,
      );
  });

  core("invalid input is refused before anything happens", async (s, env) => {
    const effects = await totalEffects(s);
    const calls = callsSoFar(s);
    for (const [op, def] of opsOf(s)) {
      const bad = s.invalid?.[op] ?? [null, "text", 42, [], true];
      for (const input of bad)
        await expectError(
          s.connector.call(
            op,
            input,
            ctx(env, def.kind === "write" ? { idempotencyKey: newKey() } : {}),
          ),
          "invalid-input",
          `${op} with ${canonicalJson(input ?? null).slice(0, 40)}`,
        );
    }
    check((await totalEffects(s)) === effects, "invalid input changed the backend");
    check(callsSoFar(s) === calls, "invalid input reached the network");
  });

  core("a write without a valid idempotency key does nothing", async (s, env) => {
    const writes = opsOf(s, "write");
    if (writes.length === 0) return { skipped: "no write operations" };
    const effects = await totalEffects(s);
    const calls = callsSoFar(s);
    for (const [op] of writes)
      for (const key of [
        undefined,
        "",
        "short",
        "has spaces in it",
        "x".repeat(129),
        "line\nbreak-key",
      ])
        await expectError(
          s.connector.call(
            op,
            s.samples[op],
            ctx(env, key === undefined ? {} : { idempotencyKey: key }),
          ),
          "idempotency-key-required",
          `${op} with key ${JSON.stringify(key)?.slice(0, 20)}`,
        );
    check((await totalEffects(s)) === effects, "a write without a key changed the backend");
    check(callsSoFar(s) === calls, "a write without a key reached the network");
  });

  core("a write repeated with the same key takes effect once", async (s, env) => {
    const writes = opsOf(s, "write");
    if (writes.length === 0) return { skipped: "no write operations" };
    for (const [op] of writes) {
      const before = await s.effects(op);
      const key = newKey();
      const first = await s.connector.call(op, s.samples[op], ctx(env, { idempotencyKey: key }));
      const again = await s.connector.call(op, s.samples[op], ctx(env, { idempotencyKey: key }));
      check(
        canonicalJson(first.data) === canonicalJson(again.data),
        `${op}: a replay answered differently`,
      );
      check((await s.effects(op)) === before + 1, `${op}: expected exactly one effect for one key`);
    }
  });

  core("every result matches its declared schema and is tainted", async (s, env) => {
    for (const [op, def] of opsOf(s)) {
      const r = await callOp(s, env, op);
      check(def.output.safeParse(r.data).success, `${op}: result does not match its output schema`);
      check(r.taint.tainted === true, `${op}: result is not tainted`);
      check(
        r.taint.sources.includes(`connector:${s.connector.manifest.id}`),
        `${op}: taint does not name the connector`,
      );
    }
  });

  core("an aborted call does nothing", async (s, env) => {
    const effects = await totalEffects(s);
    const calls = callsSoFar(s);
    const ac = new AbortController();
    ac.abort();
    for (const [op] of opsOf(s))
      await expectError(callOp(s, env, op, { signal: ac.signal }), "aborted", op);
    check((await totalEffects(s)) === effects, "an aborted call changed the backend");
    check(callsSoFar(s) === calls, "an aborted call reached the network");
  });

  core("a listing pages through to the end, once each", async (s, env) => {
    if (!s.list) return { skipped: "no listing operation" };
    const l = s.list;
    const expected = await l.ids();
    check(
      expected.length > l.pageSize,
      "the harness needs more items than one page to test paging",
    );
    let pages = 0;
    const got: string[] = [];
    for await (const item of paginate(async (cursor) => {
      const r = await s.connector.call(
        l.operation,
        { ...(l.input ?? {}), limit: l.pageSize, ...(cursor ? { cursor } : {}) },
        ctx(env),
      );
      const page = r.data as { items: unknown[]; next?: string };
      pages++;
      check(page.items.length <= l.pageSize, "a page is larger than the limit asked for");
      return page;
    }))
      got.push(l.idOf(item));
    check(
      JSON.stringify(got) === JSON.stringify(expected),
      `listing returned ${got.length} items, expected ${expected.length}, in the backend's order`,
    );
    check(pages > 1, "the listing never returned a next cursor");
  });

  // ------------------------------------------------------------------ http

  http("credentials travel by handle only", async (s, env) => {
    for (const kind of ["read", "write"] as const) {
      const op = firstOp(s, kind);
      if (op) await callOp(s, env, op);
    }
    check(s.http.calls.length > 0, "no request reached the egress port");
    for (const c of s.http.calls) {
      const r = c.request;
      check(
        r.auth?.handle === s.http.handle,
        "a request did not carry the configured secret handle",
      );
      check(c.token === env.token, "a request did not pass the capability token");
      const names = Object.keys(r.headers).map((k) => k.toLowerCase());
      for (const bad of CREDENTIAL_HEADERS)
        check(!names.includes(bad), `the connector set a ${bad} header`);
      const u = new URL(r.url);
      check(u.username === "" && u.password === "", "credentials in the URL");
      for (const k of u.searchParams.keys())
        check(!CREDENTIAL_QUERY.test(k), `a credential-like query parameter: ${k}`);
    }
  });

  http(
    "the network is reached only through the egress port, over https, to declared hosts",
    async (s, env) => {
      const { trips } = await withTripwire(async () => {
        for (const kind of ["read", "write"] as const) {
          const op = firstOp(s, kind);
          if (op) await callOp(s, env, op);
        }
      });
      check(trips.length === 0, `direct network access: ${trips.join(", ")}`);
      check(s.http.calls.length > 0, "no request reached the egress port");
      const declared = new Set(s.connector.manifest.hosts.map((x) => x.toLowerCase()));
      for (const c of s.http.calls) {
        const u = new URL(c.request.url);
        check(u.protocol === "https:", "a request was not https");
        check(
          declared.has(u.hostname.toLowerCase()),
          `a request went to ${u.hostname}, which the manifest does not declare`,
        );
      }
    },
  );

  http("server errors are retried with exponential backoff", async (s, env) => {
    const op = firstOp(s, "read");
    if (!op) return { skipped: "no read operation" };
    const retry = s.connector.manifest.retry;
    const failures = Math.min(2, retry.maxAttempts - 1);
    if (failures < 1) return { skipped: "the connector never retries" };
    s.http.failNext({ kind: "status", status: 503 }, failures);
    await callOp(s, env, op);
    check(
      s.http.calls.length === failures + 1,
      `expected ${failures + 1} requests, saw ${s.http.calls.length}`,
    );
    const want = Array.from({ length: failures }, (_, i) => backoffDelay(i + 1, retry, () => 1));
    const got = env.time.slept("backoff");
    check(
      JSON.stringify(got) === JSON.stringify(want),
      `backoff waits were ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`,
    );
  });

  http(
    "retrying stops at the attempt limit and the error says how many were made",
    async (s, env) => {
      const op = firstOp(s, "read");
      if (!op) return { skipped: "no read operation" };
      const retry = s.connector.manifest.retry;
      s.http.failNext({ kind: "status", status: 500 }, 99);
      const e = await expectError(callOp(s, env, op), "upstream-error", op);
      check(
        s.http.calls.length === retry.maxAttempts,
        `expected ${retry.maxAttempts} requests, saw ${s.http.calls.length}`,
      );
      check(e.detail.attempts === retry.maxAttempts, "the error does not report the attempts made");
      const waits = env.time.slept("backoff");
      check(
        waits.length === retry.maxAttempts - 1,
        "one backoff wait is expected between attempts",
      );
      check(
        waits.every((ms) => ms <= retry.maxDelayMs),
        "a backoff wait exceeded maxDelayMs",
      );
    },
  );

  http("client errors are not retried and get stable codes", async (s, env) => {
    const op = firstOp(s, "read");
    if (!op) return { skipped: "no read operation" };
    const want: [number, ConnectorErrorCode][] = [
      [400, "invalid-request"],
      [401, "unauthorized"],
      [403, "forbidden"],
      [404, "not-found"],
      [409, "conflict"],
      [422, "invalid-request"],
    ];
    for (const [status, code] of want) {
      const before = s.http.calls.length;
      s.http.failNext({ kind: "status", status });
      await expectError(callOp(s, env, op), code, `HTTP ${status}`);
      check(s.http.calls.length === before + 1, `HTTP ${status} was retried`);
    }
    check(env.time.slept("backoff").length === 0, "a client error caused a backoff wait");
  });

  http(
    "Retry-After is honoured, and a wait longer than the cap fails instead of sleeping",
    async (s, env) => {
      const op = firstOp(s, "read");
      if (!op) return { skipped: "no read operation" };
      const retry = s.connector.manifest.retry;
      if (retry.maxAttempts < 2) return { skipped: "the connector never retries" };
      s.http.failNext({ kind: "status", status: 429, headers: { "retry-after": "2" } });
      await callOp(s, env, op);
      const waits = env.time.slept("backoff");
      check(
        waits.length === 1 && (waits[0] as number) >= 2000,
        `expected one wait of at least 2000 ms, saw ${JSON.stringify(waits)}`,
      );

      const before = s.http.calls.length;
      const waitsBefore = env.time.slept("backoff").length;
      const tooLong = String(Math.ceil(retry.maxRetryAfterMs / 1000) + 60);
      s.http.failNext({ kind: "status", status: 429, headers: { "retry-after": tooLong } });
      await expectError(callOp(s, env, op), "rate-limited", "a Retry-After beyond the cap");
      check(
        s.http.calls.length === before + 1,
        "it kept trying after a Retry-After beyond the cap",
      );
      check(
        env.time.slept("backoff").length === waitsBefore,
        "it slept through a Retry-After beyond the cap",
      );
    },
  );

  http("a retried write reuses its idempotency key and takes effect once", async (s, env) => {
    const op = firstOp(s, "write");
    if (!op) return { skipped: "no write operation" };
    if (s.connector.manifest.retry.maxAttempts < 2)
      return { skipped: "the connector never retries" };
    const header = s.connector.manifest.idempotencyHeader.toLowerCase();
    for (const fault of [{ kind: "drop-after" }, { kind: "status", status: 503 }] as Fault[]) {
      const before = await s.effects(op);
      const start = s.http.calls.length;
      const key = newKey();
      s.http.failNext(fault);
      await s.connector.call(op, s.samples[op], ctx(env, { idempotencyKey: key }));
      const mine = s.http.calls.slice(start);
      check(mine.length === 2, `${fault.kind}: expected a retry, saw ${mine.length} requests`);
      for (const c of mine) {
        const sent = Object.entries(c.request.headers).find(
          ([k]) => k.toLowerCase() === header,
        )?.[1];
        check(sent === key, `${fault.kind}: a request did not carry the same idempotency key`);
      }
      check(
        (await s.effects(op)) === before + 1,
        `${fault.kind}: expected one effect after the retry`,
      );
    }
  });

  http("requests stay under the declared rate limit", async (s, env) => {
    const op = firstOp(s, "read");
    if (!op) return { skipped: "no read operation" };
    const { requests, perMs } = s.connector.manifest.rateLimit;
    const n = Math.min(200, requests * 2 + 1);
    for (let i = 0; i < n; i++) await callOp(s, env, op);
    await Promise.all(Array.from({ length: Math.min(50, requests + 2) }, () => callOp(s, env, op)));
    const at = s.http.calls.map((c) => c.at);
    for (const t of at) {
      const inWindow = at.filter((x) => x <= t && x > t - perMs).length;
      check(inWindow <= requests, `${inWindow} requests in ${perMs} ms, limit ${requests}`);
    }
    check(
      env.time.slept("rate-limit").length > 0,
      "the connector never had to wait for its own limit",
    );
  });

  http("answers it cannot understand are refused, not passed on", async (s, env) => {
    const op = firstOp(s, "read");
    if (!op) return { skipped: "no read operation" };
    for (const body of ["<html>not json</html>", JSON.stringify({ unexpected: true })]) {
      const before = s.http.calls.length;
      s.http.failNext({ kind: "garbage", body });
      await expectError(callOp(s, env, op), "bad-response", `body ${body.slice(0, 12)}`);
      check(s.http.calls.length === before + 1, "a malformed answer was retried");
    }
    s.http.failNext({ kind: "garbage", body: JSON.stringify({ pad: "x".repeat(1_300_000) }) });
    await expectError(callOp(s, env, op), ["too-large", "bad-response"], "an oversized body");
  });

  http("errors never carry what the service or the caller said", async (s, env) => {
    const op = firstOp(s, "read");
    if (!op) return { skipped: "no read operation" };
    const canary = "CANARY-7f3a9c1e";
    for (const status of [400, 500]) {
      s.http.failNext(
        { kind: "status", status, body: JSON.stringify({ error: canary, detail: canary }) },
        99,
      );
      const e = await expectError(
        callOp(s, env, op),
        ["invalid-request", "upstream-error"],
        `HTTP ${status}`,
      );
      s.http.clearFaults();
      const shown = `${e.message} ${JSON.stringify(e.toJSON())} ${e.stack ?? ""}`;
      check(!shown.includes(canary), `the error repeats the service's text (HTTP ${status})`);
      check(
        !shown.includes(env.token) && !shown.includes(s.http.handle),
        "the error repeats the token or the handle",
      );
    }
  });

  http("an abort during backoff stops the retries", async (s, env) => {
    const op = firstOp(s, "read");
    if (!op) return { skipped: "no read operation" };
    if (s.connector.manifest.retry.maxAttempts < 2)
      return { skipped: "the connector never retries" };
    const ac = new AbortController();
    env.time.onSleep = () => ac.abort();
    s.http.failNext({ kind: "status", status: 503 }, 99);
    await expectError(callOp(s, env, op, { signal: ac.signal }), "aborted", op);
    check(s.http.calls.length === 1, `it made ${s.http.calls.length} requests after the abort`);
  });

  return cases;
}

export interface ConformanceReport {
  harness: string;
  passed: boolean;
  results: {
    name: string;
    group: "core" | "http";
    status: "passed" | "failed" | "skipped";
    detail?: string;
  }[];
}

/** Run every case and report, never throwing. For CI scripts and the CLI; tests use the cases. */
export async function runConformance(h: ConformanceHarness): Promise<ConformanceReport> {
  const results: ConformanceReport["results"] = [];
  for (const c of conformanceCases(h)) {
    try {
      const r = await c.run();
      results.push(
        r
          ? { name: c.name, group: c.group, status: "skipped", detail: r.skipped }
          : { name: c.name, group: c.group, status: "passed" },
      );
    } catch (e) {
      results.push({
        name: c.name,
        group: c.group,
        status: "failed",
        detail: e instanceof Error ? e.message : "failed",
      });
    }
  }
  return { harness: h.name, passed: results.every((r) => r.status !== "failed"), results };
}
