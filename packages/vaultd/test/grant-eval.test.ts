import { describe, expect, it } from "vitest";
import { grant, makeEnv } from "./helpers";

/**
 * F8 (internal review): when two grants matched one tool and class, roots were unioned and the
 * call cap was the largest, allowing a pairing neither grant allowed: `/a` with cap 1 and `/b`
 * with cap 100 gave a hundred calls into `/a`. The gateway now runs a call under one single
 * grant, the one that allows where the call goes and has room under its own cap.
 */

const write = (path: string) => ({ id: "c", tool: "fs.write", args: { path, content: "x" } });
const get = (host: string) => ({
  id: "c",
  tool: "net.fetch",
  args: { method: "GET", url: `https://${host}/x` },
});

describe("one grant allows the call, under its own cap", () => {
  it("the reviewer's example: /a with cap 1 and /b with cap 100", async () => {
    const env = makeEnv();
    const { token } = await env.issue([
      grant("fs.write", ["write-local"], { roots: ["/a"], maxCallsPerRun: 1 }),
      grant("fs.write", ["write-local"], { roots: ["/b"], maxCallsPerRun: 100 }),
    ]);
    const gw = env.core.gateway;
    // The first call into /a runs under the /a grant, with that grant's constraints alone.
    expect(await gw.authorize(write("/a/x"), token)).toEqual({
      status: "allow",
      constraints: { roots: ["/a"], maxCallsPerRun: 1 },
    });
    // The second is over the /a grant's cap. /b has room, but it does not allow /a.
    expect(await gw.authorize(write("/a/y"), token)).toMatchObject({
      status: "deny",
      reason: expect.stringContaining("cap"),
    });
    for (let i = 0; i < 3; i++) {
      expect(await gw.authorize(write(`/b/${i}`), token)).toEqual({
        status: "allow",
        constraints: { roots: ["/b"], maxCallsPerRun: 100 },
      });
    }
    // Elsewhere is allowed by neither.
    expect(await gw.authorize(write("/c/x"), token)).toMatchObject({
      status: "deny",
      reason: expect.stringContaining("outside the roots"),
    });
    expect(await gw.authorize(write("/a/../b/x"), token)).toMatchObject({ status: "deny" });
  });

  it("a relative path runs under the first grant that has room, with that grant's roots", async () => {
    const env = makeEnv();
    const { token } = await env.issue([
      grant("fs.write", ["write-local"], { roots: ["/a"], maxCallsPerRun: 1 }),
      grant("fs.write", ["write-local"], { roots: ["/b"], maxCallsPerRun: 100 }),
    ]);
    const gw = env.core.gateway;
    expect(await gw.authorize(write("x"), token)).toMatchObject({
      constraints: { roots: ["/a"] },
    });
    // /a is used up: the same relative path now runs under /b, which the tool reads from /b.
    expect(await gw.authorize(write("x"), token)).toMatchObject({
      constraints: { roots: ["/b"], maxCallsPerRun: 100 },
    });
  });

  it("holds net.fetch to one grant per host, through the gateway and through the egress port", async () => {
    const env = makeEnv();
    const { token } = await env.issue([
      grant("net.fetch", ["read"], { hosts: ["api.example.com"], maxCallsPerRun: 1 }),
      grant("net.fetch", ["read"], { hosts: ["other.example.org"], maxCallsPerRun: 100 }),
    ]);
    const gw = env.core.gateway;
    expect((await gw.invoke(get("api.example.com"), token)).status).toBe("ok");
    const again = await gw.invoke(get("api.example.com"), token);
    expect(again).toMatchObject({ status: "denied", reason: expect.stringContaining("cap") });
    for (let i = 0; i < 3; i++) {
      expect((await gw.invoke(get("other.example.org"), token)).status).toBe("ok");
    }
    // The read-only egress port is held to the same rule.
    const req = (host: string) => ({
      method: "GET" as const,
      url: `https://${host}/y`,
      headers: {},
      timeoutMs: 1000,
    });
    await expect(env.core.egress.fetch(req("api.example.com"), token)).rejects.toThrow(/cap/);
    await expect(env.core.egress.fetch(req("other.example.org"), token)).resolves.toMatchObject({
      status: 200,
    });
  });

  it("the call counter belongs to the grant that ran the call, so one grant's calls do not drain another's", async () => {
    const env = makeEnv();
    const { token } = await env.issue([
      grant("fs.write", ["write-local"], { roots: ["/a"], maxCallsPerRun: 2 }),
      grant("fs.write", ["write-local"], { roots: ["/b"], maxCallsPerRun: 2 }),
    ]);
    const gw = env.core.gateway;
    for (const p of ["/a/1", "/a/2", "/b/1", "/b/2"]) {
      expect((await gw.authorize(write(p), token)).status, p).toBe("allow");
    }
    expect((await gw.authorize(write("/a/3"), token)).status).toBe("deny");
    expect((await gw.authorize(write("/b/3"), token)).status).toBe("deny");
  });
});
