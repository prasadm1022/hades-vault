import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ApiError,
  CONSOLE_ROUTES,
  createRuntimeApi,
  RUNTIME_ROUTES,
  TokenError,
  VaultClient,
  VaultdServer,
  type Endpoint,
} from "../src/index";
import { makeHarness, type Harness, type HarnessKind } from "./harness";
import { OPEN_CEILING, SECRET, stepUp } from "./helpers";

/**
 * HV-026, the hostile side of the socket: malformed, oversized and out-of-place requests are
 * refused with a clear, secret-free error, the server keeps serving, and the console routes
 * are not reachable from the runtime listener.
 */

interface Reply {
  status?: number;
  headers?: http.IncomingHttpHeaders;
  text?: string;
  json?: { ok?: boolean; result?: unknown; error?: { code: string; message: string } };
  /** Set instead of a reply when the connection failed (for example, reset after a 413). */
  error?: string;
}

function raw(
  ep: Endpoint,
  o: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
    chunks?: Buffer[];
    /** TCP only: false sends no credentials, a string sends that secret. */
    auth?: boolean | string;
    /** Issuer routes: false sends no issuer credential, a string sends that one. */
    issuer?: boolean | string;
  },
): Promise<Reply> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(o.body !== undefined ? { "content-length": String(Buffer.byteLength(o.body)) } : {}),
      ...(ep.kind === "tcp" && o.auth !== false
        ? { authorization: `Bearer ${typeof o.auth === "string" ? o.auth : ep.secret}` }
        : {}),
      // Like the real client: the issuer credential goes with the routes that need it.
      ...(ep.issuerSecret && o.issuer !== false && /\/tokens\/(issue|revoke|kill-all)$/.test(o.path)
        ? { "x-hades-issuer": typeof o.issuer === "string" ? o.issuer : ep.issuerSecret }
        : {}),
      ...o.headers,
    };
    const req = http.request({
      ...(ep.kind === "unix" ? { socketPath: ep.path } : { host: ep.host, port: ep.port }),
      method: o.method ?? "POST",
      path: o.path,
      headers,
      agent: false,
    });
    let settled = false;
    const done = (r: Reply): void => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    req.on("response", (res) => {
      const parts: Buffer[] = [];
      res.on("data", (c: Buffer) => parts.push(c));
      res.on("end", () => {
        const text = Buffer.concat(parts).toString("utf8");
        let json: Reply["json"];
        try {
          json = JSON.parse(text) as Reply["json"];
        } catch {
          json = undefined;
        }
        done({ status: res.statusCode, headers: res.headers, text, ...(json ? { json } : {}) });
      });
    });
    req.on("error", (e) => done({ error: (e as NodeJS.ErrnoException).code ?? "error" }));
    if (o.chunks) {
      for (const c of o.chunks) req.write(c);
      req.end();
    } else req.end(o.body);
  });
}

const json = (v: unknown): string => JSON.stringify(v);

describe.each<HarnessKind>(["unix", "tcp"])("server over %s", (kind) => {
  let h: Harness;
  let rt: Endpoint;
  let co: Endpoint;
  beforeEach(async () => {
    h = await makeHarness(kind, { limits: { maxBodyBytes: 4096, maxWaitMs: 20 } });
    rt = h.endpoints!.runtime;
    co = h.endpoints!.console!;
  });
  afterEach(async () => {
    await h.close();
  });

  const healthy = async (): Promise<void> => {
    for (const ep of [rt, co]) {
      const r = await raw(ep, { method: "GET", path: "/v1/health" });
      expect(r.status).toBe(200);
    }
    // And it still does real work.
    const e = await h.ports.audit.append({ actor: "probe", action: "probe.ok" });
    expect(e.action).toBe("runtime.probe.ok");
  };

  it("answers a health check, naming the listener's audience and nothing else", async () => {
    const r = await raw(rt, { method: "GET", path: "/v1/health" });
    expect(r.json).toEqual({ ok: true, result: { version: "v1", audience: "runtime" } });
    expect((await raw(co, { method: "GET", path: "/v1/health" })).json?.result).toEqual({
      version: "v1",
      audience: "console",
    });
  });

  describe("the console routes are not on the runtime listener", () => {
    it("the runtime route list has nothing that decides, redeems, clears or resets", () => {
      for (const r of RUNTIME_ROUTES) expect(r).not.toMatch(/decide|redeem|clear|reset|digest/);
      expect(CONSOLE_ROUTES).toContain("approvals/decide");
    });

    it.each([...CONSOLE_ROUTES])("%s answers 404 on the runtime listener", async (route) => {
      for (const path of [`/v1/console/${route}`, `/v1/${route}`]) {
        if (path === `/v1/${route}` && (RUNTIME_ROUTES as readonly string[]).includes(route))
          continue; // read-only routes that both listeners serve
        const r = await raw(rt, { path, body: "{}" });
        expect(r.status, path).toBe(404);
        expect(r.json?.error?.code, path).toBe("not-found");
      }
    });

    it("approving through the runtime listener changes nothing", async () => {
      const card = await h.ports.approvals.request({
        kind: "charter",
        title: "t",
        summary: "s",
        facts: {},
        requestedBy: "emp_1",
        requires: { stepUp: false, secondApprover: false },
        expiresAt: new Date(h.env.clock.now().getTime() + 60_000).toISOString(),
      });
      const body = json({ cardId: card.id, decision: "approve", by: "alice", stepUp });
      for (const path of ["/v1/approvals/decide", "/v1/console/approvals/decide"]) {
        expect((await raw(rt, { path, body })).status).toBe(404);
      }
      expect((await h.ports.approvals.get(card.id))?.status).toBe("pending");
    });

    it("runtime-only routes answer 404 on the console listener", async () => {
      for (const route of ["tokens/issue", "gateway/invoke", "egress/fetch", "audit/append"]) {
        for (const path of [`/v1/${route}`, `/v1/console/${route}`]) {
          expect((await raw(co, { path, body: "{}" })).status, path).toBe(404);
        }
      }
    });
  });

  describe("malformed requests are refused and the server carries on", () => {
    const bad: Array<[string, string | Buffer, number, string]> = [
      ["invalid JSON", "{", 400, "bad-request"],
      ["an empty body", "", 400, "bad-request"],
      ["an array", "[]", 400, "bad-request"],
      ["a string", '"x"', 400, "bad-request"],
      ["null", "null", 400, "bad-request"],
      ["invalid UTF-8", Buffer.from([0x7b, 0xff, 0xfe, 0x7d]), 400, "bad-request"],
      ["a missing field", "{}", 400, "bad-request"],
      ["the wrong type", json({ jti: 5 }), 400, "bad-request"],
      ["an unknown field", json({ jti: "x", extra: 1 }), 400, "bad-request"],
      ["a __proto__ key", '{"jti":"x","__proto__":{"a":1}}', 400, "bad-request"],
      [
        "nesting that is too deep",
        `{"jti":"x","y":${"[".repeat(40)}${"]".repeat(40)}}`,
        400,
        "bad-request",
      ],
    ];
    it.each(bad)("%s", async (_name, body, status, code) => {
      const r = await raw(rt, { path: "/v1/tokens/revoke", body });
      expect(r.status).toBe(status);
      expect(r.json).toMatchObject({ ok: false, error: { code } });
      // The message names where it went wrong, never what the caller sent.
      expect(r.json?.error?.message.length).toBeLessThan(200);
      await healthy();
    });

    it("the wrong content type, and none", async () => {
      for (const type of ["text/plain", "application/x-www-form-urlencoded", "application/json5"]) {
        const r = await raw(rt, {
          path: "/v1/tokens/revoke",
          body: json({ jti: "x" }),
          headers: { "content-type": type },
        });
        expect(r.status, type).toBe(415);
        expect(r.json?.error?.code).toBe("unsupported-media-type");
      }
      const none = await raw(rt, {
        path: "/v1/tokens/revoke",
        body: json({ jti: "x" }),
        headers: { "content-type": "" },
      });
      expect(none.status).toBe(415);
      // charset and case are fine.
      const ok = await raw(rt, {
        path: "/v1/tokens/revoke",
        body: json({ jti: "jti_1" }),
        headers: { "content-type": "Application/JSON; charset=utf-8" },
      });
      expect(ok.status).toBe(200);
    });

    it("the wrong method or path", async () => {
      for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
        const r = await raw(rt, { method, path: "/v1/tokens/revoke" });
        expect(r.status, method).toBe(405);
        expect(r.headers?.allow).toBe("POST");
      }
      for (const path of [
        "/",
        "/v1",
        "/v1/",
        "/v2/tokens/revoke",
        "/v1/tokens/revoke/",
        "/v1/tokens/revoke?x=1",
        "/v1/tokens/%72evoke",
        "/v1/../v1/tokens/revoke",
        "/v1/Tokens/revoke",
        "/v1/tokens/constructor",
        "/v1/__proto__",
        "/v1/health/x",
      ]) {
        const r = await raw(rt, { path, body: json({ jti: "x" }) });
        expect(r.status, path).toBe(404);
        expect(r.json?.error?.code, path).toBe("not-found");
      }
      await healthy();
    });
  });

  describe("oversized requests", () => {
    it("a declared length over the limit is refused before the body is read", async () => {
      const r = await raw(rt, {
        path: "/v1/audit/append",
        body: json({ entry: { actor: "a", action: "x", data: { blob: "z".repeat(6000) } } }),
      });
      // The server may close the connection before the client finishes sending; either way
      // the request failed and nothing was recorded.
      if (r.status !== undefined) {
        expect(r.status).toBe(413);
        expect(r.json?.error?.code).toBe("too-large");
      } else expect(r.error).toBeDefined();
      expect(h.env.audit.byAction("runtime.x")).toHaveLength(0);
      await healthy();
    });

    it("a chunked body with no length is cut off at the limit too", async () => {
      const chunk = Buffer.from(`${"z".repeat(1900)}`);
      const r = await raw(rt, {
        path: "/v1/audit/append",
        chunks: [
          Buffer.from('{"entry":{"actor":"a","action":"x","data":{"b":"'),
          chunk,
          chunk,
          chunk,
        ],
        headers: { "transfer-encoding": "chunked" },
      });
      if (r.status !== undefined) expect(r.status).toBe(413);
      else expect(r.error).toBeDefined();
      expect(h.env.audit.byAction("runtime.x")).toHaveLength(0);
      await healthy();
    });

    it("a body just under the limit is served", async () => {
      const body = json({ entry: { actor: "a", action: "x", data: { blob: "z".repeat(3000) } } });
      expect(Buffer.byteLength(body)).toBeLessThan(4096);
      expect((await raw(rt, { path: "/v1/audit/append", body })).status).toBe(200);
    });

    it("a lying or invalid Content-Length is refused", async () => {
      for (const len of ["-1", "abc", "1e3"]) {
        const r = await raw(rt, {
          path: "/v1/tokens/revoke",
          body: "{}",
          headers: { "content-length": len },
        });
        expect(r.status === 400 || r.error !== undefined, len).toBe(true);
      }
      await healthy();
    });

    it("an enormous header block is refused", async () => {
      const r = await raw(rt, {
        path: "/v1/tokens/revoke",
        body: "{}",
        headers: { "x-padding": "p".repeat(40_000) },
      });
      expect(r.status === 431 || r.status === 400 || r.error !== undefined).toBe(true);
      await healthy();
    });
  });

  describe("garbage on the wire", () => {
    const connect = (ep: Endpoint): net.Socket =>
      ep.kind === "unix" ? net.connect(ep.path) : net.connect(ep.port, ep.host);

    const poke = (bytes: Buffer | string, destroy = false): Promise<string> =>
      new Promise((resolve) => {
        const s = connect(rt);
        const got: Buffer[] = [];
        s.on("data", (c) => got.push(c));
        s.on("close", () => resolve(Buffer.concat(got).toString("latin1")));
        s.on("error", () => resolve("error"));
        s.write(bytes, () => {
          if (destroy) s.destroy();
          else s.end();
        });
      });

    it("survives non-HTTP bytes, binary noise, a request line with no end and a truncated body", async () => {
      expect(await poke("GARBAGE\r\n\r\n")).toMatch(/400|^$|error/);
      expect(await poke(Buffer.from([0, 1, 2, 3, 255, 254, 253]))).toBeDefined();
      await poke("POST /v1/tokens/revoke HTTP/1.1\r\nContent-Le", true);
      await poke(
        'POST /v1/tokens/revoke HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"jti"',
        true,
      );
      await poke("POST " + "a".repeat(30_000) + " HTTP/1.1\r\n\r\n");
      await healthy();
    });

    it("many connections that never send anything do not stop real work", async () => {
      const idle = Array.from({ length: 20 }, () => connect(rt));
      await healthy();
      for (const s of idle) s.destroy();
    });
  });

  it("serves many concurrent requests, each answered once and in the log once", async () => {
    const n = 40;
    const out = await Promise.all(
      Array.from({ length: n }, (_, i) =>
        h.ports.audit.append({ actor: "load", action: "load.n", data: { i } }),
      ),
    );
    expect(new Set(out.map((e) => e.seq)).size).toBe(n);
    expect(h.env.audit.byAction("runtime.load.n")).toHaveLength(n);
    // The chain is unbroken whatever the interleaving.
    const all = h.env.audit.entries;
    for (let i = 1; i < all.length; i++) expect(all[i]!.prevHash).toBe(all[i - 1]!.hash);
  });

  it("counts what it refuses, by code", async () => {
    await raw(rt, { path: "/v1/tokens/revoke", body: "{" });
    await raw(rt, { path: "/v1/nope", body: "{}" });
    await raw(rt, { method: "GET", path: "/v1/tokens/revoke" });
    const s = h.server!.stats();
    expect(s.errors["bad-request"]).toBeGreaterThanOrEqual(1);
    expect(s.errors["not-found"]).toBeGreaterThanOrEqual(1);
    expect(s.errors["method-not-allowed"]).toBeGreaterThanOrEqual(1);
    expect(s.requests).toBeGreaterThanOrEqual(3);
  });

  describe("long-polling for a card", () => {
    it("polls again after each timeout, and resolves when the console decides", async () => {
      const card = await h.ports.approvals.request({
        kind: "charter",
        title: "t",
        summary: "s",
        facts: {},
        requestedBy: "emp_1",
        requires: { stepUp: false, secondApprover: false },
        expiresAt: new Date(h.env.clock.now().getTime() + 60_000).toISOString(),
      });
      const before = h.server!.stats().requests;
      const waiting = h.ports.approvals.wait(card.id);
      await new Promise((r) => setTimeout(r, 45)); // a few 20 ms polls go by
      expect(h.server!.stats().requests - before).toBeGreaterThanOrEqual(2);
      await h.console.decide(card.id, { decision: "deny", by: "alice" });
      expect((await waiting).status).toBe("denied");
    });

    it("stopping the server ends a wait in flight instead of hanging it", async () => {
      const card = await h.ports.approvals.request({
        kind: "charter",
        title: "t",
        summary: "s",
        facts: {},
        requestedBy: "emp_1",
        requires: { stepUp: false, secondApprover: false },
        expiresAt: new Date(h.env.clock.now().getTime() + 60_000).toISOString(),
      });
      const waiting = h.ports.approvals.wait(card.id).catch((e: unknown) => e);
      await new Promise((r) => setTimeout(r, 5));
      await h.server!.close();
      expect(await waiting).toBeInstanceOf(Error);
    });
  });
});

describe("TCP: bearer secret, host and origin", () => {
  let h: Harness;
  let rt: Extract<Endpoint, { kind: "tcp" }>;
  let co: Extract<Endpoint, { kind: "tcp" }>;
  beforeEach(async () => {
    h = await makeHarness("tcp");
    rt = h.endpoints!.runtime as typeof rt;
    co = h.endpoints!.console as typeof co;
  });
  afterEach(async () => {
    await h.close();
  });

  const call = (ep: Endpoint, o: Partial<Parameters<typeof raw>[1]>) =>
    raw(ep, { path: "/v1/tokens/revoke", body: json({ jti: "jti_1" }), ...o });

  it("accepts the secret and refuses everything else, with nothing to learn from the refusal", async () => {
    expect((await call(rt, {})).status).toBe(200);
    const refused: Array<[string, Partial<Parameters<typeof raw>[1]>]> = [
      ["no credentials", { auth: false }],
      ["a wrong secret", { auth: "x".repeat(43) }],
      ["a prefix of the secret", { auth: rt.secret.slice(0, 20) }],
      ["the secret with extra", { auth: `${rt.secret}x` }],
      ["another scheme", { auth: false, headers: { authorization: `Basic ${rt.secret}` } }],
      ["a lower-case scheme", { auth: false, headers: { authorization: `bearer ${rt.secret}` } }],
      ["two values", { auth: false, headers: { authorization: `Bearer ${rt.secret} extra` } }],
      ["a browser origin", { headers: { origin: "http://evil.example" } }],
      ["a foreign Host header", { headers: { host: "evil.example" } }],
      ["a Host with another port", { headers: { host: "127.0.0.1:1" } }],
    ];
    for (const [name, o] of refused) {
      const r = await call(rt, o);
      expect(r.status, name).toBe(401);
      expect(r.json?.error?.code, name).toBe("unauthorized");
      expect(r.text, name).not.toContain(rt.secret);
    }
    // Unauthorised requests never reach a handler.
    expect(h.env.audit.byAction("token.revoked")).toHaveLength(1);
  });

  it("the console and runtime secrets are different, and neither opens the other listener", async () => {
    expect(rt.secret).not.toBe(co.secret);
    expect(rt.secret.length).toBeGreaterThanOrEqual(32);
    expect((await call(co, { path: "/v1/console/kill/state", body: "{}" })).status).toBe(200);
    for (const [ep, secret] of [
      [co, rt.secret],
      [rt, co.secret],
    ] as const) {
      const r = await call(ep, { auth: secret });
      expect(r.status).toBe(401);
    }
  });

  it("health needs the secret too", async () => {
    expect((await raw(rt, { method: "GET", path: "/v1/health", auth: false })).status).toBe(401);
    expect((await raw(rt, { method: "GET", path: "/v1/health" })).status).toBe(200);
  });

  it("only loopback, and only with a long secret", async () => {
    const s = new VaultdServer({ runtime: h.ports });
    await expect(s.listen({ runtime: { kind: "tcp", host: "0.0.0.0" as never } })).rejects.toThrow(
      /loopback/,
    );
    const s2 = new VaultdServer({ runtime: h.ports });
    await expect(s2.listen({ runtime: { kind: "tcp", secret: "short" } })).rejects.toThrow(/32/);
    const s3 = new VaultdServer({ runtime: h.ports });
    const ep = await s3.listen({
      runtime: { kind: "tcp", host: "127.0.0.1", secret: "s".repeat(40) },
    });
    expect(ep.runtime).toMatchObject({
      kind: "tcp",
      host: "127.0.0.1",
      secret: "s".repeat(40),
    });
    await s3.close();
  });

  it("a wrong secret in the client is a plain refusal, not a crash", async () => {
    const client = new VaultClient({ ...rt, secret: "w".repeat(43) });
    const e = await client.revoke("jti_1").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe("unauthorized");
    expect(String((e as Error).message)).not.toContain("w".repeat(43));
    client.close();
  });
});

describe("Unix socket: where it lives and who can reach it", () => {
  let dir: string;
  let api: ReturnType<typeof createRuntimeApi>;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "hv-vaultd-sock-"));
    const h = await makeHarness("in-process");
    api = createRuntimeApi({
      unsafeAllowUnrootedCeiling: true,
      core: h.env.core,
      audit: h.env.audit,
      tokenCeiling: OPEN_CEILING,
    });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates the socket private, and removes it on close", async () => {
    const path = join(dir, "v.sock");
    const s = new VaultdServer({ runtime: api });
    await s.listen({ runtime: { kind: "unix", path } });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(path).isSocket()).toBe(true);
    await s.close();
    expect(() => statSync(path)).toThrow();
  });

  it("refuses a directory other users could enter", async () => {
    const open = join(dir, "open");
    mkdirSync(open);
    chmodSync(open, 0o755);
    const s = new VaultdServer({ runtime: api });
    await expect(
      s.listen({ runtime: { kind: "unix", path: join(open, "v.sock") } }),
    ).rejects.toThrow(/private/);
  });

  it("refuses a path that holds a file, a live server, or an over-long name", async () => {
    const file = join(dir, "file");
    writeFileSync(file, "keep me");
    await expect(
      new VaultdServer({ runtime: api }).listen({ runtime: { kind: "unix", path: file } }),
    ).rejects.toThrow(/not a socket/);

    const path = join(dir, "v.sock");
    const first = new VaultdServer({ runtime: api });
    await first.listen({ runtime: { kind: "unix", path } });
    await expect(
      new VaultdServer({ runtime: api }).listen({ runtime: { kind: "unix", path } }),
    ).rejects.toThrow(/already listening/);
    await first.close();

    await expect(
      new VaultdServer({ runtime: api }).listen({
        runtime: { kind: "unix", path: join(dir, "x".repeat(120)) },
      }),
    ).rejects.toThrow(/too long/);
  });

  it("replaces a stale socket left by a crash", async () => {
    const path = join(dir, "v.sock");
    // A process that binds the socket and is killed without cleaning up leaves the file behind.
    spawnSync(process.execPath, [
      "-e",
      `require("net").createServer().listen(process.argv[1], () => process.kill(process.pid, "SIGKILL"))`,
      path,
    ]);
    expect(statSync(path).isSocket()).toBe(true);
    const s = new VaultdServer({ runtime: api });
    const ep = await s.listen({ runtime: { kind: "unix", path } });
    const client = new VaultClient(ep.runtime);
    expect((await client.append({ actor: "a", action: "x.y" })).action).toBe("runtime.x.y");
    client.close();
    await s.close();
  });

  it("cannot be started twice, and a console listener needs a console API", async () => {
    const s = new VaultdServer({ runtime: api });
    await s.listen({ runtime: { kind: "unix", path: join(dir, "a.sock") } });
    await expect(
      s.listen({ runtime: { kind: "unix", path: join(dir, "b.sock") } }),
    ).rejects.toThrow(/already started/);
    await s.close();
    const t = new VaultdServer({ runtime: api });
    await expect(
      t.listen({
        runtime: { kind: "unix", path: join(dir, "c.sock") },
        console: { kind: "unix", path: join(dir, "d.sock") },
      }),
    ).rejects.toThrow(/console API/);
  });
});

describe("what the server says when things go wrong inside", () => {
  it("unexpected failures become a fixed message; vaultd errors are redacted and keep their code", async () => {
    const h = await makeHarness("in-process");
    const api = createRuntimeApi({
      unsafeAllowUnrootedCeiling: true,
      core: h.env.core,
      audit: h.env.audit,
      tokenCeiling: OPEN_CEILING,
    });
    api.tokens.revoke = async (jti) => {
      if (jti === "boom") throw new Error(`database said ${SECRET}`);
      throw new TokenError("rejected hunter2 by policy");
    };
    const dir = mkdtempSync(join(tmpdir(), "hv-vaultd-err-"));
    const server = new VaultdServer({
      runtime: api,
      redact: (s) => s.replaceAll("hunter2", "[redacted]"),
    });
    const ep = (await server.listen({ runtime: { kind: "unix", path: join(dir, "v.sock") } }))
      .runtime;
    try {
      const boom = await raw(ep, { path: "/v1/tokens/revoke", body: json({ jti: "boom" }) });
      expect(boom.status).toBe(500);
      expect(boom.json).toEqual({
        ok: false,
        error: { code: "internal", message: "internal error" },
      });
      expect(boom.text).not.toContain(SECRET);
      const refused = await raw(ep, { path: "/v1/tokens/revoke", body: json({ jti: "other" }) });
      expect(refused.status).toBe(401);
      expect(refused.json?.error).toEqual({
        code: "token",
        message: "rejected [redacted] by policy",
      });
      // The server is still up.
      expect((await raw(ep, { method: "GET", path: "/v1/health" })).status).toBe(200);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the client treats the server as untrusted too", () => {
  const withServer = async (
    handler: http.RequestListener,
    f: (ep: Endpoint) => Promise<void>,
  ): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), "hv-vaultd-fake-"));
    const path = join(dir, "f.sock");
    const srv = http.createServer(handler);
    await new Promise<void>((r) => srv.listen(path, r));
    try {
      await f({ kind: "unix", path });
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const reply =
    (body: string): http.RequestListener =>
    (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
    };

  it("rejects replies that are not JSON, not the envelope, or not the right shape", async () => {
    const cases: Array<[string, string]> = [
      ["not json", "<html>hello</html>"],
      ["not the envelope", json({ hello: "world" })],
      ["a result of the wrong shape", json({ ok: true, result: { id: 7 } })],
    ];
    for (const [name, body] of cases) {
      await withServer(reply(body), async (ep) => {
        const c = new VaultClient(ep);
        const e = await c.get("card_1").catch((x: unknown) => x);
        expect(e, name).toBeInstanceOf(ApiError);
        expect((e as ApiError).code, name).toBe("bad-reply");
        c.close();
      });
    }
  });

  it("an oversized reply, a slow server and an absent server are plain errors with fixed text", async () => {
    await withServer(reply(json({ ok: true, result: "x".repeat(5000) })), async (ep) => {
      const c = new VaultClient(ep, { maxResponseBytes: 1000 });
      await expect(c.get("card_1")).rejects.toMatchObject({ code: "too-large" });
      c.close();
    });
    await withServer(
      () => {
        /* never answers */
      },
      async (ep) => {
        const c = new VaultClient(ep, { requestTimeoutMs: 30 });
        await expect(c.get("card_1")).rejects.toMatchObject({ code: "timeout" });
        c.close();
      },
    );
    const nowhere = new VaultClient({ kind: "unix", path: "/nonexistent/dir/vaultd.sock" });
    const e = await nowhere.get("card_1").catch((x: unknown) => x);
    expect(e).toMatchObject({ code: "unavailable", message: "vaultd is not reachable" });
    nowhere.close();
  });

  it("errors from vaultd come back as the classes vaultd throws", async () => {
    await withServer(
      reply(json({ ok: false, error: { code: "step-up", message: "step-up failed: invalid" } })),
      async (ep) => {
        const c = new VaultClient(ep);
        const e = await c.get("card_1").catch((x: unknown) => x);
        expect((e as Error).name).toBe("StepUpError");
        c.close();
      },
    );
  });
});
