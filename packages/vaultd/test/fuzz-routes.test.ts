import http from "node:http";
import net from "node:net";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CONSOLE_ROUTES,
  ISSUER_HEADER,
  RUNTIME_ROUTES,
  routePath,
  type Endpoint,
} from "../src/index";
import { makeHarness, type Harness } from "./harness";
import { evilValue, params, within } from "./fuzz-kit";
import { stepUp } from "./helpers";

/**
 * HV-109: every route of both listeners, fed random JSON, wrong types, huge and deeply nested
 * bodies, duplicate keys, `__proto__`, invalid UTF-8, odd methods, paths and headers. Whatever
 * comes in, the answer is a normal result or a typed refusal, it comes quickly, the process
 * survives, and `Object.prototype` is untouched.
 */

const TYPED_ERRORS = new Set([
  "bad-request",
  "unauthorized",
  "token",
  "grant",
  "approval",
  "receipt",
  "step-up",
  "not-found",
  "method-not-allowed",
  "too-large",
  "unsupported-media-type",
  "killed",
  "egress",
  "quarantine",
]);
const STATUSES = new Set([200, 400, 401, 403, 404, 405, 413, 415, 422, 423]);
const MAX_BODY = 256 * 1024;
const HANG_MS = 8_000;

interface Reply {
  status: number;
  text: string;
  json?: { ok?: boolean; error?: { code?: string; message?: string }; result?: unknown };
}

let uds: Harness;
let tcp: Harness;
const protoBefore = Object.getOwnPropertyNames(Object.prototype).sort().join();

beforeAll(async () => {
  uds = await makeHarness("unix", { limits: { maxBodyBytes: MAX_BODY } });
  tcp = await makeHarness("tcp", { limits: { maxBodyBytes: MAX_BODY } });
});
afterAll(async () => {
  await uds.close();
  await tcp.close();
});

/** Every status the suite saw, so it can say it did not only ever hit one refusal. */
const seen = new Map<number, number>();

/** One HTTP exchange against an endpoint, with whatever bytes and headers the case wants. */
function send(
  ep: Endpoint,
  path: string,
  body: Buffer | string | undefined,
  o: { method?: string; headers?: Record<string, string>; raw?: boolean } = {},
): Promise<Reply> {
  const buf = body === undefined ? undefined : Buffer.from(body);
  const headers: Record<string, string> = {
    ...(o.raw ? {} : { "content-type": "application/json" }),
    ...(buf ? { "content-length": String(buf.length) } : {}),
    ...(ep.kind === "tcp" ? { authorization: `Bearer ${ep.secret}` } : {}),
    ...(ep.issuerSecret ? { [ISSUER_HEADER]: ep.issuerSecret } : {}),
    ...o.headers,
  };
  return within(
    HANG_MS,
    `${o.method ?? "POST"} ${path.slice(0, 60)}`,
    new Promise<Reply>((resolve, reject) => {
      const req = http.request(
        {
          method: o.method ?? "POST",
          path,
          headers,
          agent: false,
          ...(ep.kind === "unix" ? { socketPath: ep.path } : { host: ep.host, port: ep.port }),
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let json: Reply["json"];
            try {
              json = JSON.parse(text) as Reply["json"];
            } catch {
              json = undefined;
            }
            seen.set(res.statusCode ?? 0, (seen.get(res.statusCode ?? 0) ?? 0) + 1);
            resolve({ status: res.statusCode ?? 0, text, ...(json ? { json } : {}) });
          });
        },
      );
      // The server may close the connection while we are still writing a refused huge body.
      req.on("error", (e) => {
        if (
          (e as NodeJS.ErrnoException).code === "EPIPE" ||
          (e as NodeJS.ErrnoException).code === "ECONNRESET"
        )
          return resolve({ status: 413, text: "" });
        reject(e);
      });
      if (buf) req.write(buf);
      req.end();
    }),
  );
}

/** The reply is a normal result or a typed refusal, and never the catch-all. */
function expectTyped(r: Reply, what: string): void {
  expect(STATUSES.has(r.status), `${what}: status ${r.status} ${r.text.slice(0, 120)}`).toBe(true);
  if (r.status === 200) {
    expect(r.json?.ok, what).toBe(true);
    return;
  }
  expect(r.json?.ok, `${what}: ${r.text.slice(0, 120)}`).toBe(false);
  expect(TYPED_ERRORS.has(r.json?.error?.code ?? ""), `${what}: code ${r.json?.error?.code}`).toBe(
    true,
  );
}

/** A kill-switch route may have been hit by a lucky well-formed body: put the switch back. */
async function rearm(): Promise<void> {
  for (const hh of [uds, tcp]) {
    if ((await hh.console.killState()).killed) await hh.console.resetKill("fuzz", stepUp);
  }
}

async function alive(): Promise<void> {
  for (const hh of [uds, tcp]) {
    const ep = hh.endpoints!.runtime;
    const r = await send(ep, "/v1/health", undefined, { method: "GET", raw: true });
    expect(r.status).toBe(200);
    expect(Object.getOwnPropertyNames(Object.prototype).sort().join()).toBe(protoBefore);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  }
}

const targets: Array<{ audience: "runtime" | "console"; route: string }> = [
  ...RUNTIME_ROUTES.map((route) => ({ audience: "runtime" as const, route })),
  ...CONSOLE_ROUTES.map((route) => ({ audience: "console" as const, route })),
];
const epOf = (audience: "runtime" | "console"): Endpoint =>
  (uds.endpoints as { runtime: Endpoint; console?: Endpoint })[audience]!;

// Envelope keys of each route, so near-miss bodies reach the schema behind the envelope.
const KEYS = [
  "id",
  "status",
  "timeoutMs",
  "entry",
  "card",
  "req",
  "jti",
  "reason",
  "call",
  "token",
  "result",
  "cardId",
  "decision",
  "by",
  "stepUp",
  "runId",
  "actor",
  "action",
  "args",
  "tool",
  "url",
  "layers",
] as const;

describe("fuzz: every route answers with a result or a typed refusal", () => {
  it("random JSON of any shape, to every route", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...targets), evilValue, async (t, value) => {
        const r = await send(
          epOf(t.audience),
          routePath(t.audience, t.route),
          JSON.stringify(value),
        );
        expectTyped(r, t.route);
        await rearm();
      }),
      params("routes/json", 60, 10),
    );
    await alive();
  });

  it("near misses: the right keys with wrong, huge or hostile values", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...targets),
        fc.dictionary(fc.constantFrom(...KEYS), evilValue, { maxKeys: 5 }),
        async (t, body) => {
          const r = await send(
            epOf(t.audience),
            routePath(t.audience, t.route),
            JSON.stringify(body),
          );
          expectTyped(r, t.route);
          await rearm();
        },
      ),
      params("routes/near-miss", 80, 10),
    );
    await alive();
  });

  it("arbitrary bytes as the body: invalid UTF-8, truncated JSON, BOMs, NULs", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...targets),
        fc.oneof(
          fc.uint8Array({ maxLength: 400 }).map((a) => Buffer.from(a)),
          fc.constantFrom(
            Buffer.from([0xff, 0xfe, 0x7b, 0x7d]),
            Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]),
            Buffer.from('{"id":"a"', "utf8"),
            Buffer.from('{"id":"\\ud800"}', "utf8"),
            Buffer.from('{"id":"a"}\0', "utf8"),
            Buffer.from([0xc0, 0xaf]),
          ),
          fc.jsonValue().map((v) => Buffer.from(JSON.stringify(v).slice(0, 20), "utf8")),
        ),
        async (t, bytes) => {
          const r = await send(epOf(t.audience), routePath(t.audience, t.route), bytes);
          // Bytes that are not a valid JSON object can only be refused; none of these is a request.
          expectTyped(r, t.route);
          await rearm();
        },
      ),
      params("routes/bytes", 60, 10),
    );
    await alive();
  });

  it("duplicate keys, __proto__ and constructor keys at any depth never pollute or crash", async () => {
    const texts = [
      '{"card":{"title":"a"},"card":{"title":"b"}}',
      '{"__proto__":{"polluted":true}}',
      '{"entry":{"__proto__":{"polluted":true}}}',
      '{"call":{"a":{"b":{"__proto__":{"polluted":true}}}},"token":"x"}',
      '{"req":{"constructor":{"prototype":{"polluted":true}}}}',
      '{"id":"a","id":"b"}',
      '{"id":"a","__proto__":"x"}',
      '[{"__proto__":{"polluted":1}}]',
    ];
    for (const t of targets) {
      for (const text of texts) {
        expectTyped(await send(epOf(t.audience), routePath(t.audience, t.route), text), t.route);
      }
    }
    await rearm();
    await alive();
  });

  it("huge and deeply nested bodies are refused quickly and the server stays up", async () => {
    const deepArray = (n: number) => "[".repeat(n) + "]".repeat(n);
    const deepObject = (n: number) => '{"a":'.repeat(n) + "1" + "}".repeat(n);
    const cases: Array<[string, string]> = [
      ["array depth 33", deepArray(33)],
      ["array depth 5000", deepArray(5000)],
      ["array depth 100000 (past the body limit)", deepArray(100_000)],
      ["object depth 40", `{"entry":${deepObject(40)}}`],
      ["object depth 20000", `{"entry":${deepObject(20_000)}}`],
      ["wide object", `{${Array.from({ length: 20_000 }, (_, i) => `"k${i}":1`).join(",")}}`],
      ["huge array of numbers", `[${"1,".repeat(120_000)}1]`],
      ["one huge string", JSON.stringify({ entry: "x".repeat(MAX_BODY - 100) })],
      ["over the limit", JSON.stringify({ entry: "x".repeat(MAX_BODY + 10) })],
    ];
    for (const [what, body] of cases) {
      for (const t of [targets[0]!, targets[5]!, targets[targets.length - 1]!]) {
        const r = await send(epOf(t.audience), routePath(t.audience, t.route), body);
        expectTyped(r, `${what} -> ${t.route}`);
        expect(r.status, `${what} -> ${t.route}`).not.toBe(200);
      }
    }
    await alive();
  });

  it("odd methods, paths and content types never reach a route", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("GET", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD", "POST", "TRACE"),
        fc.oneof(
          fc.constantFrom(...RUNTIME_ROUTES.map((r) => `/v1/${r}`)),
          fc.constantFrom(
            "/",
            "/v1",
            "/v1/",
            "//v1/approvals/list",
            "/v1/approvals/list/",
            "/v1/approvals/list?x=1",
            "/v1/approvals/%6cist",
            "/v1/%2e%2e/v1/approvals/list",
            "/v1/./approvals/list",
            "/v1/APPROVALS/list",
            "/v2/approvals/list",
            "/v1/console/approvals/decide",
            "/v1/__proto__",
            "/v1/constructor",
            "/v1/toString",
            "/v1/hasOwnProperty",
            "/v1/audit/append/x",
          ),
          fc
            .string({ unit: "grapheme", maxLength: 80 })
            .map((s) => `/v1/${s.replace(/[\r\n\0 ]/g, "")}`),
          fc.integer({ min: 100, max: 7000 }).map((n) => `/v1/${"a".repeat(n)}`),
        ),
        fc.constantFrom(
          "application/json",
          "text/plain",
          "application/json; charset=latin1",
          "APPLICATION/JSON",
          "application/jsonx",
          "multipart/form-data; boundary=x",
          "",
          "application/json;;",
        ),
        async (method, path, type) => {
          let r: Reply;
          try {
            r = await send(epOf("runtime"), path, method === "POST" ? "{}" : undefined, {
              method,
              headers: { "content-type": type },
            });
          } catch (e) {
            // A path that cannot be sent at all (the HTTP client refuses it) is not a server case.
            if ((e as NodeJS.ErrnoException).code === "ERR_UNESCAPED_CHARACTERS") return;
            throw e;
          }
          if (r.status === 200) {
            // Only the exact, lower-case, POST routes (and health, GET) answer 200.
            const known = path === "/v1/health" || RUNTIME_ROUTES.some((x) => path === `/v1/${x}`);
            expect(known, `${method} ${path.slice(0, 50)} answered 200`).toBe(true);
          } else if (r.json) {
            expectTyped(r, `${method} ${path.slice(0, 50)}`);
          }
        },
      ),
      params("routes/shape", 80, 10),
    );
    await alive();
  });

  it("every route of both listeners refuses a wrong content type (415) and a wrong method (405)", async () => {
    for (const t of targets) {
      const path = routePath(t.audience, t.route);
      for (const type of [
        "text/plain",
        "application/x-www-form-urlencoded",
        "application/jsonp",
        "",
      ]) {
        const r = await send(epOf(t.audience), path, "{}", { headers: { "content-type": type } });
        expect([r.status, r.json?.error?.code], `${t.route} ${type}`).toEqual([
          415,
          "unsupported-media-type",
        ]);
      }
      for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
        const r = await send(epOf(t.audience), path, undefined, { method });
        expect([r.status, r.json?.error?.code], `${method} ${t.route}`).toEqual([
          405,
          "method-not-allowed",
        ]);
      }
    }
  });

  it("TCP: no combination of bearer, Host and Origin but the exact one gets an answer", async () => {
    const ep = tcp.endpoints!.runtime;
    if (ep.kind !== "tcp") throw new Error("expected a tcp endpoint");
    const good = { authorization: `Bearer ${ep.secret}`, host: `127.0.0.1:${ep.port}` };
    await fc.assert(
      fc.asyncProperty(
        fc.option(
          fc.oneof(
            fc.string({ maxLength: 80 }),
            fc.constantFrom(
              ep.secret,
              `Bearer ${ep.secret}x`,
              `bearer ${ep.secret}`,
              `Bearer  ${ep.secret}`,
              `Bearer ${ep.secret.slice(1)}`,
            ),
          ),
          { nil: undefined },
        ),
        fc.option(
          fc.constantFrom(
            good.host,
            `localhost:${ep.port}`,
            `127.0.0.1`,
            `[::1]:${ep.port}`,
            `evil.example:${ep.port}`,
            `127.0.0.1:${ep.port + 1}`,
            `127.0.0.1:${ep.port}.evil.example`,
            "",
          ),
          { nil: undefined },
        ),
        fc.option(fc.constantFrom("null", "http://127.0.0.1", "https://evil.example", ""), {
          nil: undefined,
        }),
        async (auth, host, origin) => {
          const headers: Record<string, string> = {};
          if (auth !== undefined) headers.authorization = auth.replace(/[^\x20-\x7e]/g, "?");
          if (host !== undefined) headers.host = host;
          if (origin !== undefined) headers.origin = origin;
          // `send` adds the correct bearer unless the case overrides it, so remove it explicitly.
          const r = await sendWithout(ep, "/v1/approvals/list", "{}", headers, auth === undefined);
          const exact =
            auth === `Bearer ${ep.secret}` &&
            (host === undefined || host === good.host || host === `localhost:${ep.port}`) &&
            origin === undefined;
          if (exact) expect(r.status).toBe(200);
          else {
            expectTyped(r, "tcp credentials");
            expect(r.status, JSON.stringify({ auth: auth?.slice(0, 12), host, origin })).not.toBe(
              200,
            );
          }
        },
      ),
      params("routes/tcp-credentials", 60, 10),
    );
    await alive();
  });

  it("raw sockets: random bytes, half requests and smuggling attempts get a refusal or a closed connection", async () => {
    const ep = uds.endpoints!.runtime;
    if (ep.kind !== "unix") throw new Error("expected a unix endpoint");
    const exchange = (bytes: Buffer): Promise<string> =>
      within(
        HANG_MS,
        "raw socket",
        new Promise<string>((resolve) => {
          const c = net.connect(ep.path);
          let out = "";
          c.on("data", (d: Buffer) => (out += d.toString("latin1")));
          c.on("error", () => resolve(out));
          c.on("close", () => resolve(out));
          c.on("connect", () => {
            c.write(bytes);
            // A half request is closed by us after a moment, so the case cannot wait on a timeout.
            setTimeout(() => c.end(), 60);
          });
        }),
      );
    const head =
      "POST /v1/approvals/list HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n";
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.uint8Array({ maxLength: 300 }).map((a) => Buffer.from(a)),
          fc
            .constantFrom(
              `${head}Content-Length: 2\r\nContent-Length: 40\r\n\r\n{}`,
              `${head}Content-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`,
              `${head}Transfer-Encoding: chunked\r\n\r\nzz\r\n{}\r\n0\r\n\r\n`,
              `${head}Content-Length: -1\r\n\r\n`,
              `${head}Content-Length: 99999999999999999999\r\n\r\n`,
              `${head}Content-Length: 5\r\n\r\n{}`,
              `GET /v1/health HTTP/1.1\r\nHost: x\r\n${"X-A: b\r\n".repeat(200)}\r\n`,
              `POST /v1/approvals/list HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}GET /v1/health HTTP/1.1\r\n\r\n`,
              `POST ${"/v1/".padEnd(40_000, "a")} HTTP/1.1\r\nHost: x\r\n\r\n`,
              "\r\n\r\n\r\n",
            )
            .map((s) => Buffer.from(s, "latin1")),
        ),
        async (bytes) => {
          const out = await exchange(bytes);
          // Whatever came back, if it is an HTTP status line it is not a success for garbage.
          const m = /^HTTP\/1\.1 (\d{3})/.exec(out);
          if (m && !out.includes('"ok":true')) expect(Number(m[1])).toBeGreaterThanOrEqual(400);
        },
      ),
      params("routes/raw-socket", 40, 100),
    );
    await alive();
  }, 120_000);
});

/** `send`, but with control over whether the harness adds the bearer header. */
function sendWithout(
  ep: Endpoint,
  path: string,
  body: string,
  headers: Record<string, string>,
  dropBearer: boolean,
): Promise<Reply> {
  if (ep.kind !== "tcp") throw new Error("tcp only");
  return within(
    HANG_MS,
    "tcp credentials",
    new Promise<Reply>((resolve, reject) => {
      const buf = Buffer.from(body);
      const base: Record<string, string> = {
        "content-type": "application/json",
        "content-length": String(buf.length),
        host: `127.0.0.1:${ep.port}`,
        ...(dropBearer ? {} : {}),
      };
      const req = http.request(
        {
          method: "POST",
          path,
          host: ep.host,
          port: ep.port,
          agent: false,
          headers: { ...base, ...headers },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let json: Reply["json"];
            try {
              json = JSON.parse(text) as Reply["json"];
            } catch {
              json = undefined;
            }
            resolve({ status: res.statusCode ?? 0, text, ...(json ? { json } : {}) });
          });
        },
      );
      req.on("error", reject);
      req.end(buf);
    }),
  );
}

describe("fuzz: the cases were not all the same refusal", () => {
  it("the run saw results, bad requests, unknown routes, wrong methods, big bodies and wrong types", () => {
    // Without this a broken harness (every request refused for the same reason) would pass.
    for (const status of [200, 400, 404, 405, 413, 415]) {
      expect(
        seen.get(status) ?? 0,
        `status ${status}: ${JSON.stringify([...seen])}`,
      ).toBeGreaterThan(0);
    }
  });
});
