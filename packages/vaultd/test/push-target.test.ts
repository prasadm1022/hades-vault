import { describe, expect, it } from "vitest";
import { parseRemoteUrl } from "../src/index";
import { grant, makeEnv } from "./helpers";

/**
 * F6 (internal review), the gateway's half: a `git push` got an automatic policy receipt bound
 * only to the remote's name. The runtime's git tool now puts the push URL it resolved in the call
 * as `remoteUrl`, so the receipt's argument hash covers it; the gateway holds that URL to the
 * grant's hosts (and, for a local path, roots), and a network push needs a grant that names hosts.
 */

const CLASSES = ["read", "write-local", "write-external"] as const;
const push = (remoteUrl?: string) => ({
  id: "c1",
  tool: "git",
  args: {
    subcommand: "push",
    remote: "origin",
    branch: "main",
    cwd: "/ws",
    ...(remoteUrl !== undefined ? { remoteUrl } : {}),
  },
});

async function authorize(
  constraints: Parameters<typeof grant>[2],
  remoteUrl: string | undefined,
  runId = "run_1",
) {
  const env = makeEnv();
  const { token } = await env.issue([grant("git", [...CLASSES], constraints)], { runId });
  return { env, d: await env.core.gateway.authorize(push(remoteUrl), token) };
}

describe("git push is held to the grant's hosts", () => {
  it("allows a granted host, over https and over ssh", async () => {
    for (const url of ["https://github.com/acme/app.git", "git@github.com:acme/app.git"]) {
      const { d } = await authorize({ hosts: ["github.com"] }, url);
      expect(d, url).toMatchObject({ status: "allow", receiptId: expect.any(String) });
    }
    expect(
      (await authorize({ hosts: ["*.example.org"] }, "https://git.example.org/x.git")).d.status,
    ).toBe("allow");
  });

  it("refuses another host, a missing URL, and a grant that names no hosts", async () => {
    const cases: Array<[Parameters<typeof grant>[2], string | undefined, RegExp]> = [
      [{ hosts: ["github.com"] }, "https://evil.example/loot.git", /not granted/],
      [{ hosts: ["github.com"] }, "https://github.com.evil.example/x.git", /not granted/],
      [{ hosts: ["*.github.com"] }, "https://github.com/x.git", /not granted/],
      [{ hosts: ["github.com"] }, undefined, /remoteUrl/],
      [{}, "https://github.com/acme/app.git", /names its hosts/],
      [{ roots: ["/ws"] }, "https://github.com/acme/app.git", /names its hosts/],
    ];
    for (const [constraints, url, why] of cases) {
      const { d } = await authorize(constraints, url);
      expect(d, `${JSON.stringify(constraints)} ${url}`).toMatchObject({ status: "deny" });
      expect((d as { reason: string }).reason).toMatch(why);
    }
  });

  it("refuses URLs that carry credentials or run helpers, whatever the host grant says", async () => {
    for (const url of [
      "https://user:secret@github.com/acme/app.git",
      "ext::sh -c touch% /tmp/x",
      "ftp://github.com/x.git",
      "../outside.git",
      "https:///github.com/x.git",
    ]) {
      const { d } = await authorize({ hosts: ["github.com", "*.com"] }, url);
      expect(d, url).toMatchObject({ status: "deny" });
    }
  });

  it("holds a local remote to the roots", async () => {
    const roots = { roots: ["/ws"] };
    expect((await authorize(roots, "/ws/remote.git")).d.status).toBe("allow");
    expect((await authorize(roots, "file:///ws/remote.git")).d.status).toBe("allow");
    expect((await authorize(roots, "/elsewhere/loot.git")).d).toMatchObject({
      status: "deny",
      reason: expect.stringContaining("outside the roots"),
    });
    expect((await authorize(roots, "/ws/../etc/x.git")).d.status).toBe("deny");
  });

  it("binds the URL into the receipt: the same push to another URL is a different call", async () => {
    const env = makeEnv();
    const { token } = await env.issue([grant("git", [...CLASSES], { hosts: ["github.com"] })]);
    await env.core.gateway.authorize(push("https://github.com/acme/app.git"), token);
    await env.core.gateway.authorize(push("https://github.com/acme/other.git"), token);
    const hashes = env.audit.byAction("gateway.allow").map((e) => e.data.argsHash);
    expect(hashes).toHaveLength(2);
    expect(hashes[0]).not.toBe(hashes[1]);
  });

  it("leaves every other git subcommand alone", async () => {
    const env = makeEnv();
    const { token } = await env.issue([grant("git", [...CLASSES], {})]);
    for (const subcommand of ["status", "log", "commit", "add"]) {
      const d = await env.core.gateway.authorize(
        { id: "c", tool: "git", args: { subcommand } },
        token,
      );
      expect(d.status, subcommand).toBe("allow");
    }
  });
});

describe("parseRemoteUrl", () => {
  it("reads the same URLs the runtime's git tool reads", () => {
    expect(parseRemoteUrl("https://GitHub.com/a/b.git")).toEqual({
      kind: "network",
      host: "github.com",
    });
    expect(parseRemoteUrl("ssh://git@github.com:22/a/b.git")).toEqual({
      kind: "network",
      host: "github.com",
    });
    expect(parseRemoteUrl("git@github.com:a/b.git")).toEqual({
      kind: "network",
      host: "github.com",
    });
    expect(parseRemoteUrl("/srv/x.git")).toEqual({ kind: "local", path: "/srv/x.git" });
    expect(parseRemoteUrl("file:///srv/x.git")).toEqual({ kind: "local", path: "/srv/x.git" });
    for (const bad of [
      "",
      "ext::sh -c x",
      "https://u:p@h.example/x",
      "ftp://h/x",
      "file://h/x",
      "./x",
      "https:///x",
      "a\nb",
    ])
      expect(parseRemoteUrl(bad), bad).toBeUndefined();
  });
});
