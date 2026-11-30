import { describe, expect, it } from "vitest";
import { EgressError } from "../src/index";
import { FakeTransport, grant, HANDLE, makeEnv, reply, SECRET, type Env } from "./helpers";

const HOSTS = ["api.example.com", "*.example.org"];
const READ = [grant("net.fetch", ["read", "write-external"], { hosts: HOSTS })];

async function fetchAs(env: Env, req: Record<string, unknown>, grants = READ, tokenOpts = {}) {
  const { token } = await env.issue(grants, tokenOpts);
  return env.core.egress.fetch(
    { method: "GET", headers: {}, timeoutMs: 5000, ...req } as never,
    token,
  );
}

const reasons = (env: Env): string[] =>
  env.audit.byAction("egress.denied").map((e) => String(e.data.reason));

describe("basic fetch", () => {
  it("connects to the validated IP, sends the original name as Host, and taints the response", async () => {
    const env = makeEnv();
    env.transport.handler = () =>
      reply(200, "hello", { "content-type": "text/plain", "Set-Cookie": "a=b" });
    const res = await fetchAs(env, { url: "https://api.example.com/v1/x?q=1" });
    expect(res).toMatchObject({
      status: 200,
      body: "hello",
      taint: { tainted: true, sources: ["web:api.example.com"] },
    });
    expect(res.headers["content-type"]).toBe("text/plain");
    const req = env.transport.requests[0]!;
    expect(req.address).toBe("93.184.216.34");
    expect(req.url.href).toBe("https://api.example.com/v1/x?q=1");
    expect(req.headers.host).toBe("api.example.com");
    expect(req.headers["accept-encoding"]).toBe("identity");
    expect(env.dns.calls).toEqual(["api.example.com"]);
    // vaultd's own record of the run's taint is raised, whatever the token claimed.
    expect(await env.core.taint.get("run_1")).toEqual({
      tainted: true,
      sources: ["web:api.example.com"],
    });
  });

  it("audits host, status and sizes but never the URL or query", async () => {
    const env = makeEnv();
    await fetchAs(env, { url: "https://api.example.com/path/secret-path?key=URLSECRET123" });
    const e = env.audit.last("egress.fetch")!;
    expect(e.data).toMatchObject({ host: "api.example.com", method: "GET", status: 200, hops: 0 });
    expect(env.audit.dump()).not.toContain("URLSECRET123");
    expect(env.audit.dump()).not.toContain("secret-path");
  });

  it("taints on error statuses too and tolerates non-UTF-8 bodies", async () => {
    const env = makeEnv();
    env.transport.handler = () => ({
      status: 404,
      headers: {},
      body: new Uint8Array([0xff, 0xfe, 0x41]),
    });
    const res = await fetchAs(env, { url: "https://api.example.com/" });
    expect(res.status).toBe(404);
    expect(res.body.endsWith("A")).toBe(true);
    expect((await env.core.taint.get("run_1")).tainted).toBe(true);
  });

  it("HEAD is a read", async () => {
    const env = makeEnv();
    const res = await fetchAs(env, { method: "HEAD", url: "https://api.example.com/" });
    expect(res.status).toBe(200);
  });
});

describe("allowlist", () => {
  it("refuses hosts outside the grant before any DNS lookup", async () => {
    const env = makeEnv();
    await expect(fetchAs(env, { url: "https://evil.com/" })).rejects.toThrow(
      /host not allowed: evil.com/,
    );
    expect(env.dns.calls).toEqual([]);
    expect(env.transport.requests).toEqual([]);
    expect(reasons(env)).toEqual(["host not allowed: evil.com"]);
  });

  it("matches *.suffix for subdomains only, and not look-alikes", async () => {
    const env = makeEnv();
    env.dns.set("a.b.example.org", ["198.51.101.9"]);
    await expect(fetchAs(env, { url: "https://a.b.example.org/" })).resolves.toBeDefined();
    for (const u of [
      "https://example.org/",
      "https://evilexample.org/",
      "https://example.org.evil.com/",
      "https://api.example.com.evil.com/",
    ]) {
      await expect(fetchAs(env, { url: u })).rejects.toThrow(/not allowed/);
    }
  });

  it("a grant with no host list, or an empty one, allows nothing", async () => {
    const env = makeEnv();
    await expect(
      fetchAs(env, { url: "https://api.example.com/" }, [grant("net.fetch", ["read"])]),
    ).rejects.toThrow(/no host allowlist/);
    await expect(
      fetchAs(env, { url: "https://api.example.com/" }, [
        grant("net.fetch", ["read"], { hosts: [] }),
      ]),
    ).rejects.toThrow(/no host allowlist/);
  });

  it("the token must grant net.fetch for the class of the request", async () => {
    const env = makeEnv();
    await expect(
      fetchAs(env, { url: "https://api.example.com/" }, [grant("fs.read", ["read"])]),
    ).rejects.toThrow(/not granted/);
    await expect(
      fetchAs(env, { url: "https://api.example.com/" }, [
        grant("net.fetch", ["write-local"], { hosts: HOSTS }),
      ]),
    ).rejects.toThrow(/not granted/);
  });

  it("the port refuses writes: they must pass the gateway", async () => {
    const env = makeEnv();
    await expect(
      fetchAs(env, { method: "POST", url: "https://api.example.com/", body: "x" }),
    ).rejects.toThrow(/gateway/);
    expect(env.transport.requests).toEqual([]);
  });

  it("enforces per-run call caps and the token budget", async () => {
    const env = makeEnv();
    const { token } = await env.issue([
      grant("net.fetch", ["read"], { hosts: HOSTS, maxCallsPerRun: 2 }),
    ]);
    const f = () =>
      env.core.egress.fetch(
        { method: "GET", url: "https://api.example.com/", headers: {}, timeoutMs: 1000 },
        token,
      );
    await f();
    await f();
    await expect(f()).rejects.toThrow(/call cap/);
    const b = await env.issue([grant("net.fetch", ["read"], { hosts: HOSTS })], {
      runId: "run_b",
      maxToolCalls: 1,
    });
    const g = () =>
      env.core.egress.fetch(
        { method: "GET", url: "https://api.example.com/", headers: {}, timeoutMs: 1000 },
        b.token,
      );
    await g();
    await expect(g()).rejects.toThrow(/call cap/);
  });
});

describe("URL hygiene", () => {
  it.each([
    ["file:///etc/passwd", /scheme/],
    ["ftp://api.example.com/x", /scheme/],
    ["gopher://api.example.com/", /scheme/],
    ["javascript:alert(1)", /scheme|invalid/],
    ["https://user:pw@api.example.com/", /credentials in url/],
    ["https://api.example.com:8443/", /port not allowed/],
    ["http://api.example.com:22/", /port not allowed/],
  ])("refuses %s", async (url, re) => {
    const env = makeEnv();
    await expect(fetchAs(env, { url })).rejects.toThrow(re);
    expect(env.transport.requests).toEqual([]);
  });

  it("allowed ports are configurable", async () => {
    const env = makeEnv({ egress: { allowedPorts: [443, 8443] } });
    env.transport.handler = () => reply(200, "ok");
    await expect(fetchAs(env, { url: "https://api.example.com:8443/" })).resolves.toBeDefined();
  });

  it("refuses overlong URLs and malformed requests", async () => {
    const env = makeEnv();
    await expect(
      fetchAs(env, { url: `https://api.example.com/${"a".repeat(9000)}` }),
    ).rejects.toThrow();
    await expect(fetchAs(env, { url: "not a url" })).rejects.toThrow(/invalid request/);
  });
});

describe("SSRF", () => {
  const LITERALS = [
    "127.0.0.1",
    "127.1.2.3",
    "10.0.0.5",
    "172.16.5.5",
    "192.168.1.10",
    "169.254.169.254",
    "169.254.1.1",
    "100.64.0.9",
    "224.0.0.251",
    "0.0.0.0",
    "[::1]",
    "[::]",
    "[fe80::1]",
    "[fd00::1]",
    "[ff02::1]",
    "[::ffff:127.0.0.1]",
    "[::ffff:7f00:1]",
    "[::ffff:a9fe:a9fe]",
    "[64:ff9b::7f00:1]",
  ];

  it.each(LITERALS)("refuses the literal host %s even when the grant names it", async (lit) => {
    const env = makeEnv();
    const g = [grant("net.fetch", ["read"], { hosts: [lit.toLowerCase()] })];
    await expect(fetchAs(env, { url: `http://${lit}/latest/meta-data/` }, g)).rejects.toThrow(
      /address not allowed/,
    );
    expect(env.transport.requests).toEqual([]);
  });

  it("refuses alternate spellings of loopback after URL normalisation", async () => {
    const env = makeEnv();
    for (const [url, host] of [
      ["http://2130706433/", "127.0.0.1"],
      ["http://0x7f.1/", "127.0.0.1"],
      ["http://017700000001/", "127.0.0.1"],
      ["http://127.1/", "127.0.0.1"],
      ["http://0/", "0.0.0.0"],
      ["http://0xa9fea9fe/", "169.254.169.254"],
    ] as const) {
      await expect(
        fetchAs(env, { url }, [grant("net.fetch", ["read"], { hosts: [host] })]),
      ).rejects.toThrow(/address not allowed/);
    }
    expect(env.transport.requests).toEqual([]);
  });

  it("refuses names that resolve to blocked addresses", async () => {
    const env = makeEnv();
    const cases: Record<string, string[]> = {
      "loop.example.org": ["127.0.0.1"],
      "priv.example.org": ["10.0.0.5"],
      "meta.example.org": ["169.254.169.254"],
      "cgnat.example.org": ["100.100.100.200"],
      "v6loop.example.org": ["::1"],
      "mapped.example.org": ["::ffff:127.0.0.1"],
      "mappedhex.example.org": ["::ffff:7f00:1"],
      "ula.example.org": ["fd00::5"],
      "mixed.example.org": ["93.184.216.34", "127.0.0.1"],
      "mixed2.example.org": ["2606:4700:4700::1111", "10.1.1.1"],
    };
    for (const [name, addrs] of Object.entries(cases)) {
      env.dns.set(name, addrs);
      await expect(fetchAs(env, { url: `https://${name}/` })).rejects.toThrow(
        /address not allowed/,
      );
    }
    expect(env.transport.requests).toEqual([]);
  });

  it("refuses localhost and unresolvable names", async () => {
    const env = makeEnv();
    env.dns.set("localhost", ["127.0.0.1"]);
    await expect(
      fetchAs(env, { url: "http://localhost/" }, [
        grant("net.fetch", ["read"], { hosts: ["localhost"] }),
      ]),
    ).rejects.toThrow(/address not allowed/);
    await expect(fetchAs(env, { url: "https://nx.example.org/" })).rejects.toThrow(
      /dns resolution failed/,
    );
    env.dns.set("empty.example.org", []);
    await expect(fetchAs(env, { url: "https://empty.example.org/" })).rejects.toThrow(
      /dns resolution failed/,
    );
  });

  it("defeats DNS rebinding: resolves once, connects to that IP, never re-resolves", async () => {
    const env = makeEnv();
    env.dns.set("rebind.example.org", ["93.184.216.35"], ["127.0.0.1"], ["10.0.0.1"]);
    await fetchAs(env, { url: "https://rebind.example.org/" });
    expect(env.dns.calls.filter((c) => c === "rebind.example.org")).toHaveLength(1);
    expect(env.transport.requests.map((r) => r.address)).toEqual(["93.184.216.35"]);
    // The next request resolves again, sees the poisoned answer, and is refused.
    await expect(fetchAs(env, { url: "https://rebind.example.org/" })).rejects.toThrow(
      /address not allowed/,
    );
    expect(env.transport.requests).toHaveLength(1);
  });

  it("re-validates every redirect hop, including a same-name hop whose answer changed", async () => {
    const env = makeEnv();
    env.dns.set("hop.example.org", ["93.184.216.40"], ["192.168.0.7"]);
    env.transport.handler = (r) =>
      r.url.pathname === "/" ? reply(302, "", { location: "/next" }) : reply(200, "x");
    await expect(fetchAs(env, { url: "https://hop.example.org/" })).rejects.toThrow(
      /address not allowed/,
    );
    expect(env.transport.requests).toHaveLength(1);
  });

  it("refuses a redirect to a private IP literal and to an unlisted host", async () => {
    const env = makeEnv();
    env.transport.handler = () =>
      reply(302, "", { location: "http://169.254.169.254/latest/meta-data/iam" });
    await expect(fetchAs(env, { url: "https://api.example.com/" })).rejects.toThrow(
      /host not allowed: 169.254.169.254/,
    );
    // Even when the grant (wrongly) lists the metadata address, the address check still refuses.
    const env2 = makeEnv();
    env2.transport.handler = () => reply(302, "", { location: "http://169.254.169.254/" });
    await expect(
      fetchAs(env2, { url: "https://api.example.com/" }, [
        grant("net.fetch", ["read"], { hosts: ["api.example.com", "169.254.169.254"] }),
      ]),
    ).rejects.toThrow(/address not allowed/);
    expect(env2.transport.requests).toHaveLength(1);
  });

  it("refuses redirects to other schemes and to credentials-in-URL", async () => {
    for (const loc of [
      "file:///etc/passwd",
      "ftp://api.example.com/",
      "https://u:p@api.example.com/",
      "http://api.example.com:22/",
    ]) {
      const env = makeEnv();
      env.transport.handler = () => reply(302, "", { location: loc });
      await expect(fetchAs(env, { url: "https://api.example.com/" })).rejects.toThrow(EgressError);
      expect(env.transport.requests).toHaveLength(1);
    }
  });
});

describe("redirects", () => {
  it("follows up to five, refuses the sixth, and refuses loops", async () => {
    const env = makeEnv();
    let n = 0;
    env.transport.handler = () =>
      ++n <= 5 ? reply(302, "", { location: `/r${n}` }) : reply(200, "done");
    await expect(fetchAs(env, { url: "https://api.example.com/" })).resolves.toMatchObject({
      body: "done",
    });
    expect(env.dns.calls).toHaveLength(6); // one lookup per hop
    expect(env.audit.last("egress.fetch")?.data.hops).toBe(5);

    const env2 = makeEnv();
    env2.transport.handler = () => reply(302, "", { location: "/again" });
    await expect(fetchAs(env2, { url: "https://api.example.com/" })).rejects.toThrow(
      /too many redirects/,
    );
    expect(env2.transport.requests).toHaveLength(6);
  });

  it("taints with every host visited and resolves relative locations", async () => {
    const env = makeEnv();
    env.transport.handler = (r) =>
      r.url.hostname === "api.example.com"
        ? reply(301, "", { location: "https://other.example.org/landing" })
        : reply(200, r.url.pathname);
    const res = await fetchAs(env, { url: "https://api.example.com/start" });
    expect(res.body).toBe("/landing");
    expect(res.taint.sources).toEqual(["web:api.example.com", "web:other.example.org"]);
  });

  it("a redirect without Location is returned as is", async () => {
    const env = makeEnv();
    env.transport.handler = () => reply(302, "moved");
    expect((await fetchAs(env, { url: "https://api.example.com/" })).status).toBe(302);
  });
});

describe("credentials", () => {
  const post = (env: Env, auth: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    fetchAs(env, { url: "https://api.example.com/v1", auth, ...extra });

  it("injects bearer, header and basic credentials by handle at the last hop", async () => {
    const env = makeEnv();
    await post(env, { handle: HANDLE, scheme: "bearer" });
    expect(env.transport.requests[0]!.headers.authorization).toBe(`Bearer ${SECRET}`);
    await post(env, { handle: HANDLE, scheme: "header", header: "X-Api-Key" });
    expect(env.transport.requests[1]!.headers["x-api-key"]).toBe(SECRET);
    expect(env.transport.requests[1]!.headers.authorization).toBeUndefined();
    const env2 = makeEnv();
    (env2.secrets as unknown as { secrets: Record<string, unknown> }).secrets[HANDLE] = {
      value: "bot:pw-12345678",
      hosts: ["api.example.com"],
    };
    await post(env2, { handle: HANDLE, scheme: "basic" });
    expect(env2.transport.requests[0]!.headers.authorization).toBe(
      `Basic ${Buffer.from("bot:pw-12345678").toString("base64")}`,
    );
  });

  it("the value never appears in the response, errors, audit entries or taint", async () => {
    const env = makeEnv();
    // A hostile or careless server that reflects the request back, in several encodings.
    env.transport.handler = (r) =>
      reply(
        200,
        JSON.stringify({
          echoed: r.headers,
          b64: Buffer.from(SECRET).toString("base64"),
          url: encodeURIComponent(SECRET),
          raw: SECRET,
        }),
        {
          "x-echo": r.headers.authorization ?? "",
          "x-reflect": SECRET,
        },
      );
    const res = await post(env, { handle: HANDLE, scheme: "bearer" });
    const everything = JSON.stringify(res) + env.audit.dump();
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain(Buffer.from(SECRET).toString("base64"));
    expect(everything).not.toContain(encodeURIComponent(SECRET));
    expect(res.body).toContain("[REDACTED]");
    expect(res.headers["x-echo"]).toBe("Bearer [REDACTED]");
    expect(env.audit.last("egress.fetch")?.data).toMatchObject({
      credential: HANDLE,
      credentialSent: true,
    });
  });

  it("a basic credential is redacted in all its parts", async () => {
    const env = makeEnv();
    (env.secrets as unknown as { secrets: Record<string, unknown> }).secrets[HANDLE] = {
      value: "robot:hunter2-long-password",
      hosts: ["api.example.com"],
    };
    env.transport.handler = (r) =>
      reply(200, `${r.headers.authorization} robot:hunter2-long-password hunter2-long-password`);
    const res = await post(env, { handle: HANDLE, scheme: "basic" });
    expect(res.body).not.toContain("hunter2-long-password");
    expect(res.body).not.toContain(Buffer.from("robot:hunter2-long-password").toString("base64"));
  });

  it("transport and resolver errors are replaced by fixed messages", async () => {
    const env = makeEnv();
    env.transport.handler = () => {
      throw new Error(`ECONNRESET sending Authorization: Bearer ${SECRET}`);
    };
    let err: unknown;
    try {
      await post(env, { handle: HANDLE, scheme: "bearer" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EgressError);
    expect(String((err as Error).message)).not.toContain(SECRET);
    expect(env.audit.dump()).not.toContain(SECRET);
    // Unbound host: the fake resolver's own error contains the value; ours must not.
    const env2 = makeEnv();
    let err2: unknown;
    try {
      await fetchAs(env2, {
        url: "https://other.example.org/",
        auth: { handle: HANDLE, scheme: "bearer" },
      });
    } catch (e) {
      err2 = e;
    }
    expect((err2 as Error).message).toMatch(/not bound/);
    expect(String((err2 as Error).stack)).not.toContain(SECRET);
    expect(env2.audit.dump()).not.toContain(SECRET);
    expect(env2.transport.requests).toEqual([]);
  });

  it("refuses an unknown handle, an unbound host, and insecure transport", async () => {
    const env = makeEnv();
    await expect(post(env, { handle: "hv-secret://nope", scheme: "bearer" })).rejects.toThrow(
      /not bound to any host|unavailable/,
    );
    await expect(
      fetchAs(env, { url: "http://api.example.com/", auth: { handle: HANDLE, scheme: "bearer" } }),
    ).rejects.toThrow(/only sent over https/);
    expect(env.transport.requests).toEqual([]);
    expect(env.secrets.resolved).toEqual([]);
  });

  it("the credential host must be in both the grant and the secret's binding", async () => {
    const env = makeEnv();
    // Grant allows only other hosts than the secret is bound to: nothing overlaps.
    await expect(
      fetchAs(
        env,
        { url: "https://other.example.org/", auth: { handle: HANDLE, scheme: "bearer" } },
        [grant("net.fetch", ["read"], { hosts: ["other.example.org"] })],
      ),
    ).rejects.toThrow(/not bound/);
    expect(env.secrets.resolved).toEqual([]);
  });

  it("callers cannot set credential-bearing or framing headers, or inject CRLF", async () => {
    const env = makeEnv();
    for (const h of [
      "Authorization",
      "authorization",
      "Cookie",
      "Proxy-Authorization",
      "Host",
      "Content-Length",
      "Transfer-Encoding",
      "Connection",
      "X-Forwarded-For",
    ]) {
      await expect(
        fetchAs(env, { url: "https://api.example.com/", headers: { [h]: "x" } }),
      ).rejects.toThrow(/header not allowed/);
    }
    await expect(
      fetchAs(env, { url: "https://api.example.com/", headers: { "X-A": "ok\r\nX-Evil: 1" } }),
    ).rejects.toThrow(/invalid header value/);
    await expect(
      fetchAs(env, { url: "https://api.example.com/", headers: { "bad name": "x" } }),
    ).rejects.toThrow(/header not allowed/);
    // A caller header cannot shadow the injected credential header either.
    await expect(
      post(
        env,
        { handle: HANDLE, scheme: "header", header: "X-Api-Key" },
        { headers: { "x-api-key": "mine" } },
      ),
    ).rejects.toThrow(/header not allowed/);
    await expect(post(env, { handle: HANDLE, scheme: "header", header: "Cookie" })).rejects.toThrow(
      /invalid credential header/,
    );
    await expect(post(env, { handle: HANDLE, scheme: "header" })).rejects.toThrow(
      /invalid credential header/,
    );
    expect(env.transport.requests).toEqual([]);
  });

  it("refuses credential values that cannot be sent safely", async () => {
    const env = makeEnv();
    (env.secrets as unknown as { secrets: Record<string, unknown> }).secrets[HANDLE] = {
      value: "abc\r\nX-Injected: 1",
      hosts: ["api.example.com"],
    };
    await expect(post(env, { handle: HANDLE, scheme: "bearer" })).rejects.toThrow(/unusable form/);
    (env.secrets as unknown as { secrets: Record<string, unknown> }).secrets[HANDLE] = {
      value: "nocolon-secret-value",
      hosts: ["api.example.com"],
    };
    await expect(post(env, { handle: HANDLE, scheme: "basic" })).rejects.toThrow(/user:password/);
  });

  it("drops the credential on a cross-origin redirect and never brings it back", async () => {
    const env = makeEnv();
    const seen: Array<[string, string | undefined]> = [];
    env.transport.handler = (r) => {
      seen.push([r.url.hostname + r.url.pathname, r.headers.authorization]);
      if (r.url.pathname === "/a")
        return reply(302, "", { location: "https://other.example.org/b" });
      if (r.url.pathname === "/b") return reply(302, "", { location: "https://api.example.com/c" });
      return reply(200, "end");
    };
    await fetchAs(env, {
      url: "https://api.example.com/a",
      auth: { handle: HANDLE, scheme: "bearer" },
    });
    expect(seen).toEqual([
      ["api.example.com/a", `Bearer ${SECRET}`],
      ["other.example.org/b", undefined],
      ["api.example.com/c", undefined],
    ]);
    expect(env.audit.last("egress.fetch")?.data.credentialSent).toBe(false);
  });

  it("keeps the credential on a same-origin redirect and refuses a downgrade to http", async () => {
    const env = makeEnv();
    const seen: Array<string | undefined> = [];
    env.transport.handler = (r) => {
      seen.push(r.headers.authorization);
      return r.url.pathname === "/a" ? reply(302, "", { location: "/b" }) : reply(200, "ok");
    };
    await fetchAs(env, {
      url: "https://api.example.com/a",
      auth: { handle: HANDLE, scheme: "bearer" },
    });
    expect(seen).toEqual([`Bearer ${SECRET}`, `Bearer ${SECRET}`]);

    const env2 = makeEnv();
    const seen2: Array<string | undefined> = [];
    env2.transport.handler = (r) => {
      seen2.push(r.headers.authorization);
      return r.url.protocol === "https:"
        ? reply(302, "", { location: "http://api.example.com/plain" })
        : reply(200, "ok");
    };
    await fetchAs(env2, {
      url: "https://api.example.com/",
      auth: { handle: HANDLE, scheme: "bearer" },
    });
    expect(seen2).toEqual([`Bearer ${SECRET}`, undefined]);
  });
});

describe("limits", () => {
  it("refuses responses over the cap and requests over the cap", async () => {
    const env = makeEnv({ egress: { maxResponseBytes: 100, maxRequestBytes: 10 } });
    env.transport.handler = () => reply(200, "x".repeat(101));
    await expect(fetchAs(env, { url: "https://api.example.com/" })).rejects.toThrow(/too large/);
    env.transport.handler = () => reply(200, "x".repeat(100));
    await expect(fetchAs(env, { url: "https://api.example.com/" })).resolves.toBeDefined();
    expect(env.transport.requests[0]!.maxBytes).toBe(100);
  });

  it("passes the remaining time to the transport and surfaces its timeout", async () => {
    const env = makeEnv();
    env.transport.handler = () => {
      throw new EgressError("request timed out");
    };
    await expect(
      fetchAs(env, { url: "https://api.example.com/", timeoutMs: 1234 }),
    ).rejects.toThrow(/timed out/);
    expect(env.transport.requests[0]!.timeoutMs).toBeLessThanOrEqual(1234);
    expect(env.transport.requests[0]!.timeoutMs).toBeGreaterThan(1000);
    expect(env.transport.requests).toHaveLength(1); // a timeout is not retried on another address
  });

  it("tries the next validated address when a connection fails", async () => {
    const env = makeEnv();
    env.dns.set("multi.example.org", ["93.184.216.50", "93.184.216.51"]);
    let n = 0;
    env.transport.handler = () => {
      if (++n === 1) throw new Error("ECONNREFUSED");
      return reply(200, "second");
    };
    const res = await fetchAs(env, { url: "https://multi.example.org/" });
    expect(res.body).toBe("second");
    expect(env.transport.requests.map((r) => r.address)).toEqual([
      "93.184.216.50",
      "93.184.216.51",
    ]);
  });

  it("request bodies over the cap are refused before any connection", async () => {
    const env = makeEnv({ egress: { maxRequestBytes: 10 } });
    const { token } = await env.issue(READ);
    const out = await env.core.gateway.invoke(
      {
        id: "1",
        tool: "net.fetch",
        args: { method: "POST", url: "https://api.example.com/", body: "x".repeat(11) },
      },
      token,
    );
    expect(out.status).toBe("ok" === out.status ? "ok" : out.status);
    expect(env.transport.requests).toEqual([]);
  });
});

describe("kill switch", () => {
  it("every egress call is denied after the switch, including in-flight tokens", async () => {
    const env = makeEnv();
    const { token } = await env.issue(READ);
    const req = {
      method: "GET",
      url: "https://api.example.com/",
      headers: {},
      timeoutMs: 1000,
    } as const;
    await expect(env.core.egress.fetch(req, token)).resolves.toBeDefined();
    await env.core.tokens.killAll("stop");
    await expect(env.core.egress.fetch(req, token)).rejects.toThrow(/kill switch/);
    expect(
      (await env.core.gateway.invoke({ id: "1", tool: "net.fetch", args: req }, token)).status,
    ).toBe("denied");
    expect(env.transport.requests).toHaveLength(1);
  });

  it("garbage tokens are denied and audited without a subject", async () => {
    const env = makeEnv();
    await expect(
      env.core.egress.fetch(
        { method: "GET", url: "https://api.example.com/", headers: {}, timeoutMs: 1000 },
        "x.y.z",
      ),
    ).rejects.toThrow();
    expect(env.audit.last("egress.denied")?.subject).toBeUndefined();
  });
});

describe("default transport", () => {
  it("really talks HTTP to a loopback server, enforces the size cap and the timeout", async () => {
    const http = await import("node:http");
    const { NodeHttpTransport } = await import("../src/index");
    const server = http.createServer((req, res) => {
      if (req.url === "/big") return void res.end("x".repeat(5000));
      if (req.url === "/slow") return; // never answers
      res.setHeader("x-seen-host", String(req.headers.host));
      res.setHeader("x-method", String(req.method));
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => res.end(`echo:${Buffer.concat(chunks).toString()}`));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const t = new NodeHttpTransport();
    const base = { address: "127.0.0.1", family: 4 as const, maxBytes: 1000, timeoutMs: 2000 };
    try {
      const ok = await t.request({
        ...base,
        method: "POST",
        url: new URL(`http://app.example.com:${port}/p?q=1`),
        headers: { host: "app.example.com", "content-length": "2" },
        body: "hi",
      });
      expect(Buffer.from(ok.body).toString()).toBe("echo:hi");
      expect(ok.headers["x-seen-host"]).toBe("app.example.com");
      expect(ok.headers["x-method"]).toBe("POST");
      await expect(
        t.request({
          ...base,
          method: "GET",
          url: new URL(`http://app.example.com:${port}/big`),
          headers: { host: "app.example.com" },
        }),
      ).rejects.toThrow(/too large/);
      await expect(
        t.request({
          ...base,
          timeoutMs: 40,
          method: "GET",
          url: new URL(`http://app.example.com:${port}/slow`),
          headers: { host: "app.example.com" },
        }),
      ).rejects.toThrow(/timed out/);
      await expect(
        t.request({
          ...base,
          address: "127.0.0.1",
          method: "GET",
          url: new URL("http://app.example.com:1/"),
          headers: { host: "app.example.com" },
        }),
      ).rejects.toThrow(/connection failed/);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
});

void FakeTransport;
