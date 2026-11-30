/** HV-096: the SDK pieces on their own: retry maths, rate limiter, paging, HTTP client, base connector. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { EgressPort, EgressRequest, EgressResponse } from "@hades/schemas";
import { ToolSpec, isReserved } from "@hades/schemas";
import {
  BaseConnector,
  ConnectorError,
  EgressHttp,
  FakeTime,
  HttpJsonConnector,
  RateLimiter,
  RetryPolicy,
  backoffDelay,
  collect,
  connectorCatalogEntries,
  connectorToolSpecs,
  deriveIdempotencyKey,
  isValidIdempotencyKey,
  manifestProblems,
  paginate,
  parseRetryAfter,
  type CallContext,
  type ConnectorManifest,
} from "../src/index";
import { BASE, CONFIG, HANDLE, HOST } from "./harness";

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return e instanceof ConnectorError ? e.code : `not a ConnectorError: ${String(e)}`;
  }
  return "no error";
};

describe("backoff and Retry-After", () => {
  const p = { baseDelayMs: 100, maxDelayMs: 1000 };
  it("doubles from the base and stops at the cap (jitter fixed at 1)", () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => backoffDelay(n, p, () => 1))).toEqual([
      100, 200, 400, 800, 1000, 1000,
    ]);
  });
  it("stays within [0, cap] for any jitter, and a huge attempt count does not overflow", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5000 }),
        fc.double({ min: -5, max: 5, noNaN: true }),
        (n, r) => {
          const d = backoffDelay(n, p, () => r);
          return Number.isInteger(d) && d >= 0 && d <= p.maxDelayMs;
        },
      ),
    );
  });
  it("parses delta-seconds and HTTP dates, and ignores everything else", () => {
    const now = Date.UTC(2026, 10, 30, 12, 0, 0);
    expect(parseRetryAfter("3", now)).toBe(3000);
    expect(parseRetryAfter(" 0 ", now)).toBe(0);
    expect(parseRetryAfter("Mon, 30 Nov 2026 12:00:10 GMT", now)).toBe(10_000);
    expect(parseRetryAfter("Mon, 30 Nov 2026 11:00:00 GMT", now)).toBe(0);
    for (const bad of [undefined, "", "-1", "1.5", "soon", "99999999999", "2026-11-30T12:00:10Z"])
      expect(parseRetryAfter(bad, now), String(bad)).toBeUndefined();
  });
  it("rejects a policy whose cap is below its base", () => {
    expect(RetryPolicy.safeParse({ baseDelayMs: 500, maxDelayMs: 100 }).success).toBe(false);
    expect(RetryPolicy.parse({})).toMatchObject({ maxAttempts: 4, baseDelayMs: 250 });
  });
});

describe("the rate limiter", () => {
  it("lets a burst through, then makes the next caller wait for the oldest request to age out", async () => {
    const t = new FakeTime();
    const lim = new RateLimiter({ requests: 2, perMs: 1000 }, t);
    const start = t.now();
    await lim.acquire();
    await lim.acquire();
    expect(t.now() - start).toBe(0);
    await lim.acquire();
    expect(t.now() - start).toBe(1000);
    expect(t.slept("rate-limit")).toEqual([1000]);
  });

  it("never admits more than the limit in any window, with concurrent callers", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 1, max: 40 }),
        fc.array(fc.integer({ min: 0, max: 700 }), { minLength: 1, maxLength: 30 }),
        async (requests, perMs, gaps) => {
          const t = new FakeTime();
          const lim = new RateLimiter({ requests, perMs }, t);
          const admitted: number[] = [];
          const one = async (delay: number) => {
            if (delay > 0) await t.sleep(delay);
            await lim.acquire();
            admitted.push(t.now());
          };
          await Promise.all(gaps.map((g) => one(g % 50)));
          return admitted.every(
            (a) => admitted.filter((x) => x <= a && x > a - perMs).length <= requests,
          );
        },
      ),
      { numRuns: 60 },
    );
  });

  it("stops a clock that does not advance instead of spinning", async () => {
    const lim = new RateLimiter(
      { requests: 1, perMs: 10 },
      { now: () => 0, sleep: async () => undefined },
    );
    await lim.acquire();
    expect(await code(lim.acquire())).toBe("invalid-config");
  });

  it("rejects a nonsense limit", () => {
    const t = new FakeTime();
    for (const l of [
      { requests: 0, perMs: 10 },
      { requests: 1.5, perMs: 10 },
      { requests: 1, perMs: 0 },
    ])
      expect(() => new RateLimiter(l, t)).toThrow(TypeError);
  });

  it("an abort while waiting rejects", async () => {
    const t = new FakeTime();
    const lim = new RateLimiter({ requests: 1, perMs: 1000 }, t);
    await lim.acquire();
    const ac = new AbortController();
    t.onSleep = () => ac.abort();
    expect(await code(lim.acquire(ac.signal))).toBe("aborted");
  });
});

describe("pagination helpers", () => {
  const pages =
    (data: Record<string, { items: number[]; next?: string }>) => async (c: string | undefined) =>
      data[c ?? "start"] as { items: number[]; next?: string };

  it("yields every item in order across pages and stops at the last", async () => {
    const got = await collect(
      pages({
        start: { items: [1, 2], next: "a" },
        a: { items: [3], next: "b" },
        b: { items: [4, 5] },
      }),
    );
    expect(got).toEqual([1, 2, 3, 4, 5]);
  });
  it("treats an empty cursor like no cursor, and an empty listing as empty", async () => {
    expect(await collect(pages({ start: { items: [1], next: "" } }))).toEqual([1]);
    expect(await collect(pages({ start: { items: [] } }))).toEqual([]);
  });
  it("stops a service that repeats a cursor", async () => {
    const loop = pages({ start: { items: [1], next: "a" }, a: { items: [2], next: "a" } });
    expect(await code(collect(loop))).toBe("pagination-loop");
  });
  it("stops a service that never ends", async () => {
    let n = 0;
    const endless = async () => ({ items: [n], next: String(++n) });
    expect(await code(collect(endless, { maxPages: 5 }))).toBe("pagination-limit");
    n = 0;
    expect(
      await code(collect(async () => ({ items: [1, 2, 3], next: String(++n) }), { maxItems: 7 })),
    ).toBe("pagination-limit");
  });
  it("is lazy: fetching stops when the consumer stops", async () => {
    let fetched = 0;
    const it = paginate(async () => ({ items: [1, 2], next: String(++fetched) }));
    for await (const _x of it) break;
    expect(fetched).toBe(1);
  });
});

// ------------------------------------------------------------------ the HTTP client

function stub(answer: (req: EgressRequest, n: number) => Partial<EgressResponse> | Error) {
  const seen: { req: EgressRequest; token: string }[] = [];
  const egress: EgressPort = {
    async fetch(req, token) {
      seen.push({ req, token });
      const a = answer(req, seen.length);
      if (a instanceof Error) throw a;
      return {
        status: 200,
        headers: {},
        body: "{}",
        taint: { tainted: true, sources: ["web:x"] },
        ...a,
      };
    },
  };
  return { egress, seen };
}
const client = (
  egress: EgressPort,
  over: Partial<ConstructorParameters<typeof EgressHttp>[0]> = {},
) => {
  const time = new FakeTime();
  return {
    time,
    http: new EgressHttp({
      egress,
      baseUrl: `${BASE}/v1`,
      hosts: [HOST],
      auth: CONFIG.auth,
      rateLimit: { requests: 100, perMs: 1000 },
      deps: time.deps(),
      ...over,
    }),
  };
};
const ctx = { token: "tok_1" };

describe("EgressHttp", () => {
  it("builds the request: base path, sorted query, JSON body, handle auth, key header", async () => {
    const { egress, seen } = stub(() => ({ status: 201, body: '{"ok":true}' }));
    const { http } = client(egress);
    const r = await http.request(
      {
        method: "POST",
        path: "/items",
        query: { b: 2, a: "x y", skip: undefined },
        body: { n: 1 },
        idempotencyKey: "key-12345678",
      },
      ctx,
    );
    expect(r).toMatchObject({ status: 201, json: { ok: true }, attempts: 1 });
    expect(r.taint.tainted).toBe(true);
    const { req, token } = seen[0] as (typeof seen)[number];
    expect(token).toBe("tok_1");
    expect(req.url).toBe(`${BASE}/v1/items?a=x+y&b=2`);
    expect(req.body).toBe('{"n":1}');
    expect(req.auth).toEqual({ handle: HANDLE, scheme: "bearer" });
    expect(req.headers).toMatchObject({
      "idempotency-key": "key-12345678",
      "content-type": "application/json",
    });
  });

  it("will not build a client for an unsafe base URL or a host it was not given", () => {
    const { egress } = stub(() => ({}));
    const bad: Partial<ConstructorParameters<typeof EgressHttp>[0]>[] = [
      { baseUrl: `http://${HOST}` },
      { baseUrl: `https://user:pw@${HOST}` },
      { baseUrl: `${BASE}?x=1` },
      { baseUrl: `${BASE}#frag` },
      { baseUrl: "api.sandbox.example" },
      { baseUrl: "https://evil.example" },
    ];
    for (const b of bad) expect(() => client(egress, b), JSON.stringify(b)).toThrow(ConnectorError);
  });

  it("refuses paths that could leave the base: dots, double slashes, authority tricks", async () => {
    const { egress, seen } = stub(() => ({}));
    const { http } = client(egress);
    for (const path of [
      "items",
      "/../admin",
      "/a/../b",
      "//evil.example/x",
      "/items?x=1",
      "/a b",
      "/x\n",
    ])
      expect(await code(http.request({ method: "GET", path }, ctx)), path).toMatch(
        /invalid-input|host-not-allowed/,
      );
    expect(seen).toHaveLength(0);
  });

  it("keeps an @ in a path in the path: the host is the configured one", async () => {
    const { egress, seen } = stub(() => ({}));
    await client(egress).http.request({ method: "GET", path: "/@evil.example" }, ctx);
    expect(new URL(seen[0]?.req.url ?? "").hostname).toBe(HOST);
    expect(seen[0]?.req.url).toBe(`${BASE}/v1/@evil.example`);
  });

  it("refuses a write without a key, and credential or key headers set by the caller", async () => {
    const { egress, seen } = stub(() => ({}));
    const { http } = client(egress);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const)
      expect(await code(http.request({ method, path: "/x" }, ctx)), method).toBe(
        "idempotency-key-required",
      );
    for (const h of [
      "Authorization",
      "cookie",
      "X-Api-Key",
      "proxy-authorization",
      "Idempotency-Key",
    ])
      expect(
        await code(http.request({ method: "GET", path: "/x", headers: { [h]: "v" } }, ctx)),
        h,
      ).toBe("invalid-config");
    expect(seen).toHaveLength(0);
  });

  it("does not follow or accept redirects, and maps the final status to a stable code", async () => {
    const { egress } = stub(() => ({ status: 302, headers: { location: "https://evil.example" } }));
    expect(await code(client(egress).http.request({ method: "GET", path: "/x" }, ctx))).toBe(
      "invalid-request",
    );
  });

  it("treats a thrown egress error as a network failure, retries it, and reports the attempts", async () => {
    const { egress, seen } = stub(() => new Error("connection reset: secret detail"));
    const { http, time } = client(egress, { retry: { maxAttempts: 3 } });
    let err: unknown;
    try {
      await http.request({ method: "GET", path: "/x" }, ctx);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConnectorError);
    expect((err as ConnectorError).code).toBe("network");
    expect((err as ConnectorError).detail.attempts).toBe(3);
    expect((err as ConnectorError).message).not.toContain("secret detail");
    expect(seen).toHaveLength(3);
    expect(time.slept("backoff")).toEqual([250, 500]);
  });

  it("does not retry when maxAttempts is 1", async () => {
    const { egress, seen } = stub(() => ({ status: 503 }));
    expect(
      await code(
        client(egress, { retry: { maxAttempts: 1 } }).http.request(
          { method: "GET", path: "/x" },
          ctx,
        ),
      ),
    ).toBe("upstream-error");
    expect(seen).toHaveLength(1);
  });

  it("answers 429 with rate-limited once the attempts are used", async () => {
    const { egress } = stub(() => ({ status: 429 }));
    expect(
      await code(
        client(egress, { retry: { maxAttempts: 2 } }).http.request(
          { method: "GET", path: "/x" },
          ctx,
        ),
      ),
    ).toBe("rate-limited");
  });

  it("retries a write with the same key on every attempt", async () => {
    const { egress, seen } = stub((_r, n) =>
      n < 3 ? { status: 502 } : { status: 201, body: "{}" },
    );
    const { http } = client(egress);
    await http.request(
      { method: "POST", path: "/x", body: {}, idempotencyKey: "same-key-1234" },
      ctx,
    );
    expect(seen.map((s) => s.req.headers["idempotency-key"])).toEqual([
      "same-key-1234",
      "same-key-1234",
      "same-key-1234",
    ]);
  });

  it("rejects answers that are too large, not JSON, or not an egress response at all", async () => {
    const big = "x".repeat(100);
    expect(
      await code(
        client(stub(() => ({ body: big })).egress, { maxResponseBytes: 50 }).http.request(
          { method: "GET", path: "/x" },
          ctx,
        ),
      ),
    ).toBe("too-large");
    expect(
      await code(
        client(stub(() => ({ body: "nope" })).egress).http.request(
          { method: "GET", path: "/x" },
          ctx,
        ),
      ),
    ).toBe("bad-response");
    const odd = { fetch: async () => ({ status: "200", body: 1 }) } as unknown as EgressPort;
    expect(await code(client(odd).http.request({ method: "GET", path: "/x" }, ctx))).toBe(
      "bad-response",
    );
  });

  it("accepts an empty 204 body as no content", async () => {
    const r = await client(stub(() => ({ status: 204, body: "" })).egress).http.request(
      { method: "GET", path: "/x" },
      ctx,
    );
    expect(r.json).toBeUndefined();
  });
});

// ------------------------------------------------------------------ manifests and the base class

const okManifest = (): ConnectorManifest => ({
  id: "demo",
  version: "1.0.0",
  description: "demo",
  hosts: ["api.example.com"],
  idempotencyHeader: "Idempotency-Key",
  rateLimit: { requests: 5, perMs: 1000 },
  retry: RetryPolicy.parse({}),
  operations: {
    "things.get": {
      kind: "read",
      actionClass: "read",
      description: "get",
      input: z.object({ id: z.string() }),
      output: z.object({ id: z.string() }),
    },
    "things.make": {
      kind: "write",
      actionClass: "write-external",
      description: "make",
      input: z.object({ n: z.number() }),
      output: z.object({ ok: z.boolean() }),
    },
  },
});

describe("manifests", () => {
  it("accepts a good one", () => expect(manifestProblems(okManifest())).toEqual([]));

  it.each<[string, (m: ConnectorManifest) => void, RegExp]>([
    ["a bad id", (m) => (m.id = "Bad_ID"), /id must/],
    ["a bad version", (m) => (m.version = "1"), /semver/],
    ["a host with a scheme", (m) => (m.hosts = ["https://api.example.com"]), /hosts/],
    ["a wildcard host", (m) => (m.hosts = ["*.example.com"]), /hosts/],
    ["a bad idempotency header", (m) => (m.idempotencyHeader = "bad header"), /idempotencyHeader/],
    ["a zero rate limit", (m) => (m.rateLimit = { requests: 0, perMs: 1 }), /rateLimit/],
    ["no operations", (m) => (m.operations = {}), /no operations/],
    [
      "a bad operation name",
      (m) => (m.operations["Bad Name"] = m.operations["things.get"]!),
      /bad name/,
    ],
    [
      "a read with a write class",
      (m) => (m.operations["things.get"]!.actionClass = "write-external"),
      /must have class read/,
    ],
    [
      "a write with class read",
      (m) => (m.operations["things.make"]!.actionClass = "read"),
      /cannot have class read/,
    ],
    [
      "a write with class write-local",
      (m) => (m.operations["things.make"]!.actionClass = "write-local"),
      /cannot have class write-local/,
    ],
  ])("flags %s", (_n, mutate, re) => {
    const m = okManifest();
    mutate(m);
    expect(manifestProblems(m).join("|")).toMatch(re);
  });

  it("makes a connector with a bad manifest impossible to build", () => {
    class C extends BaseConnector {
      protected async perform() {
        return { data: {} };
      }
    }
    const m = okManifest();
    m.operations["things.make"]!.actionClass = "read";
    expect(() => new C(m)).toThrow(ConnectorError);
  });
});

describe("the base connector", () => {
  class Demo extends BaseConnector {
    performed = 0;
    constructor(private readonly reply: () => unknown = () => ({ id: "a" })) {
      super(okManifest());
    }
    protected async perform(op: string) {
      this.performed++;
      return {
        data: op === "things.make" ? { ok: true } : this.reply(),
        taint: { tainted: true, sources: ["web:demo"] },
      };
    }
  }
  const c: CallContext = { token: "t" };

  it("checks in order: operation, abort, key, input; and does nothing on any refusal", async () => {
    const d = new Demo();
    expect(await code(d.call("nope", {}, c))).toBe("unknown-operation");
    const ac = new AbortController();
    ac.abort();
    expect(await code(d.call("things.get", { id: "a" }, { ...c, signal: ac.signal }))).toBe(
      "aborted",
    );
    expect(await code(d.call("things.make", { n: "not a number" }, c))).toBe(
      "idempotency-key-required",
    );
    expect(
      await code(d.call("things.make", { n: "x" }, { ...c, idempotencyKey: "key-12345678" })),
    ).toBe("invalid-input");
    expect(await code(d.call("things.get", { id: 5 }, c))).toBe("invalid-input");
    expect(d.performed).toBe(0);
  });

  it("names the failed fields but never their values", async () => {
    const d = new Demo();
    const secret = ["sk", "live", "PLANTEDVALUE123"].join("_");
    try {
      await d.call("things.get", { id: 5, extra: secret, n: { deep: secret } }, c);
      expect.unreachable();
    } catch (e) {
      expect((e as ConnectorError).message).toContain("id");
      expect(JSON.stringify(e)).not.toContain("PLANTEDVALUE");
    }
  });

  it("returns schema-checked data and merges the backend's taint with its own", async () => {
    const r = await new Demo().call("things.get", { id: "a" }, c);
    expect(r.data).toEqual({ id: "a" });
    expect(r.taint).toEqual({ tainted: true, sources: ["web:demo", "connector:demo"] });
  });

  it("refuses a backend answer that does not match the declared output", async () => {
    expect(await code(new Demo(() => ({ id: 5 })).call("things.get", { id: "a" }, c))).toBe(
      "bad-response",
    );
  });

  it("treats Object.prototype names as unknown operations", async () => {
    for (const op of ["__proto__", "constructor", "toString", "hasOwnProperty"])
      expect(await code(new Demo().call(op, {}, c)), op).toBe("unknown-operation");
  });
});

describe("idempotency keys", () => {
  it("accepts 8 to 128 safe characters only", () => {
    for (const k of ["abcdefgh", "a".repeat(128), "run_1:call-2.x"])
      expect(isValidIdempotencyKey(k), k).toBe(true);
    for (const k of [
      "short",
      "a".repeat(129),
      "has space ok",
      "line\nbreak1",
      "",
      undefined,
      12345678,
      "\u00fcn\u00efcode-key",
    ])
      expect(isValidIdempotencyKey(k), String(k)).toBe(false);
  });

  it("derives one stable valid key per logical call", () => {
    const call = {
      runId: "run_1",
      callId: "c1",
      tool: "demo.things.make",
      args: { n: 1, m: [1, 2] },
    };
    const k = deriveIdempotencyKey(call);
    expect(isValidIdempotencyKey(k)).toBe(true);
    expect(deriveIdempotencyKey({ ...call, args: { m: [1, 2], n: 1 } })).toBe(k);
    for (const other of [
      { runId: "run_2" },
      { callId: "c2" },
      { tool: "demo.x" },
      { args: { n: 2 } },
    ])
      expect(deriveIdempotencyKey({ ...call, ...other })).not.toBe(k);
  });
});

describe("what a connector hands the rest of the system", () => {
  it("builds tool specs and catalog entries with the declared classes", () => {
    const m = okManifest();
    const specs = connectorToolSpecs(m);
    expect(specs.map((s) => s.name)).toEqual(["demo.things.get", "demo.things.make"]);
    for (const s of specs) expect(ToolSpec.safeParse(s).success).toBe(true);
    expect(specs[1]?.inputSchema).toMatchObject({
      type: "object",
      properties: { n: { type: "number" } },
    });
    expect(connectorCatalogEntries(m)).toEqual([
      { name: "demo.things.get", actionClass: "read", untrustedOutput: true },
      { name: "demo.things.make", actionClass: "write-external", untrustedOutput: true },
    ]);
  });

  it("the reference connector declares reads as read and writes as external writes", () => {
    const c = new HttpJsonConnector(CONFIG, stub(() => ({})).egress);
    const entries = Object.fromEntries(
      connectorCatalogEntries(c.manifest).map((e) => [e.name, e.actionClass]),
    );
    expect(entries).toEqual({
      "http-json.items.list": "read",
      "http-json.items.get": "read",
      "http-json.items.create": "write-external",
      "http-json.items.delete": "write-external",
    });
    expect(Object.values(entries).filter(isReserved)).toEqual([]);
  });
});

describe("connector configuration is by handle and fails closed", () => {
  const egress = stub(() => ({})).egress;
  it("takes a secret handle and nothing else as auth, and does not echo a bad value", () => {
    const notAHandle = ["sk", "live", "NOTAREALKEY1234"].join("_");
    let message = "";
    try {
      new HttpJsonConnector({ ...CONFIG, auth: { handle: notAHandle, scheme: "bearer" } }, egress);
    } catch (e) {
      expect(e).toBeInstanceOf(ConnectorError);
      message = (e as ConnectorError).message;
    }
    expect(message).toContain("auth");
    expect(message).not.toContain("NOTAREALKEY");
  });
  it("refuses a missing credential, a plain http base URL and credentials in the URL", () => {
    expect(() => new HttpJsonConnector({ baseUrl: BASE } as never, egress)).toThrow(ConnectorError);
    expect(() => new HttpJsonConnector({ ...CONFIG, baseUrl: `http://${HOST}` }, egress)).toThrow(
      ConnectorError,
    );
    expect(
      () => new HttpJsonConnector({ ...CONFIG, baseUrl: `https://u:p@${HOST}` }, egress),
    ).toThrow(ConnectorError);
  });
});
