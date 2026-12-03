import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ActionClass,
  CLEAN_TAINT,
  isReserved,
  type Grant,
  type TokenRequest,
} from "@hades/schemas";
import { afterEach, describe, expect, it } from "vitest";
import {
  ApiError,
  createRuntimeApi,
  GrantError,
  rootedCeilingProblem,
  runOnlyEndpoint,
  runVaultd,
  startVaultd,
  TokenError,
  VaultClient,
  VaultdServer,
  VaultdStartError,
  workspaceCeiling,
  type Endpoint,
} from "../src/index";
import { grant, makeEnv, OPEN_CEILING } from "./helpers";

/**
 * F1 (internal review): whoever reached the runtime listener chose its own layers, so one
 * `tokens/issue` returned `*` with all nine classes. vaultd now adds a ceiling the caller cannot
 * see, and tokens/issue, tokens/revoke and tokens/kill-all need an issuer credential.
 */

const EVERYTHING: Grant[] = [{ tool: "*", classes: [...ActionClass.options], constraints: {} }];
const request = (layers: Grant[][]): TokenRequest => ({
  runId: "run_1",
  employeeId: "emp_1",
  layers,
  taint: CLEAN_TAINT,
  ttlSeconds: 600,
});
const classesOf = (grants: Grant[]): Set<string> => new Set(grants.flatMap((g) => g.classes));

describe("token ceiling", () => {
  it("the reviewer's request (every tool, all nine classes) yields no reserved class", async () => {
    const env = makeEnv();
    const rt = createRuntimeApi({
      core: env.core,
      audit: env.audit,
      // The CLI's old ceiling: roots only, every class. It used to be the only layer vaultd added.
      ceiling: [{ tool: "*", classes: [...ActionClass.options], constraints: { roots: ["/ws"] } }],
    });
    const { token, claims } = await rt.tokens.issue(request([EVERYTHING]));
    expect([...classesOf(claims.grants)].filter((c) => isReserved(c as ActionClass))).toEqual([]);
    expect(classesOf(claims.grants)).toEqual(new Set(["read", "write-local", "write-external"]));
    // Only tools vaultd's catalog knows, and the operator's roots still apply.
    const known = new Set(env.core.catalog.names());
    expect(claims.grants.every((g) => known.has(g.tool))).toBe(true);
    expect(claims.grants.every((g) => g.constraints.roots?.[0] === "/ws")).toBe(true);
    // An irreversible git subcommand is not even a card: the class is not on the token.
    const d = await rt.gateway.authorize(
      { id: "c1", tool: "git", args: { subcommand: "zap" } },
      token,
    );
    expect(d).toMatchObject({ status: "deny", reason: expect.stringContaining("not granted") });
  });

  it("a caller's layer cannot add a tool or a class the ceiling lacks", async () => {
    const env = makeEnv();
    const rt = createRuntimeApi({
      unsafeAllowUnrootedCeiling: true,
      core: env.core,
      audit: env.audit,
      tokenCeiling: { tools: ["fs.*"] },
    });
    const ask = [
      grant("*", ["read", "write-local", "write-external", "money", "irreversible"]),
      grant("net.fetch", ["read"]),
      grant("evil.tool", ["read"]),
    ];
    const { claims } = await rt.tokens.issue(request([ask]));
    expect(claims.grants.length).toBeGreaterThan(0);
    expect(claims.grants.every((g) => g.tool.startsWith("fs."))).toBe(true);
    expect(classesOf(claims.grants).has("money")).toBe(false);
    expect(classesOf(claims.grants).has("irreversible")).toBe(false);
  });

  it("reserved classes appear only when the operator lists them, and only those", async () => {
    const env = makeEnv();
    env.core.catalog.register({ name: "pay.send", actionClass: "money" });
    const rt = createRuntimeApi({
      unsafeAllowUnrootedCeiling: true,
      core: env.core,
      audit: env.audit,
      tokenCeiling: { allowReservedClasses: ["money"] },
    });
    const { claims } = await rt.tokens.issue(request([EVERYTHING]));
    expect(classesOf(claims.grants).has("money")).toBe(true);
    expect(classesOf(claims.grants).has("irreversible")).toBe(false);
    expect(classesOf(claims.grants).has("publish")).toBe(false);
  });

  it("a request with no layers is refused instead of becoming the ceiling itself", async () => {
    const env = makeEnv();
    const rt = createRuntimeApi({
      unsafeAllowUnrootedCeiling: true,
      core: env.core,
      audit: env.audit,
    });
    await expect(rt.tokens.issue(request([]))).rejects.toThrow(TokenError);
    await expect(rt.tokens.issue({ ...request([EVERYTHING]), runId: 7 } as never)).rejects.toThrow(
      TokenError,
    );
  });

  it("a mistyped ceiling fails at wiring, not at the first token", () => {
    const env = makeEnv();
    // Rooted (F12), so what fails below is the typo and nothing else.
    const base = { core: env.core, audit: env.audit, ceiling: workspaceCeiling(["/ws"]) };
    expect(() => createRuntimeApi({ ...base, tokenCeiling: { tools: ["f*"] } })).toThrow(
      GrantError,
    );
    expect(() =>
      createRuntimeApi({ ...base, tokenCeiling: { allowReservedClasses: ["read" as never] } }),
    ).toThrow(GrantError);
    expect(() => createRuntimeApi({ ...base, ceiling: [{ tool: "f*" } as never] })).toThrow();
  });
});

describe.each(["unix", "tcp"] as const)("issuer credential over %s", (kind) => {
  let dir: string | undefined;
  let server: VaultdServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function start(): Promise<{ ep: Endpoint; env: ReturnType<typeof makeEnv> }> {
    const env = makeEnv();
    server = new VaultdServer({
      runtime: createRuntimeApi({
        unsafeAllowUnrootedCeiling: true,
        core: env.core,
        audit: env.audit,
        tokenCeiling: OPEN_CEILING,
      }),
    });
    if (kind === "unix") dir = mkdtempSync(join(tmpdir(), "hv-issuer-"));
    const eps = await server.listen({
      runtime: kind === "unix" ? { kind: "unix", path: join(dir as string, "r.sock") } : { kind },
    });
    return { ep: eps.runtime, env };
  }

  it("code holding only the run endpoint can authorize but not issue, revoke or kill", async () => {
    const { ep, env } = await start();
    expect(ep.issuerSecret?.length).toBeGreaterThanOrEqual(32);
    const orchestrator = new VaultClient(ep);
    const runOnly = new VaultClient(runOnlyEndpoint(ep));
    const wrong = new VaultClient({ ...ep, issuerSecret: "x".repeat(43) });
    try {
      const { token, claims } = await orchestrator.issue(request([[grant("fs.read", ["read"])]]));
      // The run endpoint does everything a run needs.
      expect(
        await runOnly.authorize({ id: "c1", tool: "fs.read", args: { path: "/a" } }, token),
      ).toMatchObject({ status: "allow" });
      // It cannot mint, revoke or switch everything off.
      for (const client of [runOnly, wrong]) {
        const attempts = [
          client.issue(request([EVERYTHING])),
          client.revoke(claims.jti),
          client.killAll("denial of service"),
        ];
        for (const a of attempts) {
          await expect(a).rejects.toSatisfy(
            (e) => e instanceof ApiError && e.code === "unauthorized",
          );
        }
      }
      expect((await env.core.killSwitch.state()).killed).toBe(false);
      // The orchestrator can.
      await orchestrator.revoke(claims.jti);
      await expect(
        runOnly.authorize({ id: "c2", tool: "fs.read", args: { path: "/a" } }, token),
      ).resolves.toMatchObject({ status: "deny" });
    } finally {
      orchestrator.close();
      runOnly.close();
      wrong.close();
    }
  });

  it("is distinct from the other credentials and belongs to the runtime listener only", async () => {
    const env = makeEnv();
    const rt = createRuntimeApi({
      unsafeAllowUnrootedCeiling: true,
      core: env.core,
      audit: env.audit,
    });
    const s = new VaultdServer({ runtime: rt, console: {} as never });
    const secret = "s".repeat(40);
    await expect(
      s.listen({ runtime: { kind: "tcp", secret, issuerSecret: secret } }),
    ).rejects.toThrow(/differ/);
    const s2 = new VaultdServer({ runtime: rt, console: {} as never });
    await expect(
      s2.listen({
        runtime: { kind: "tcp" },
        console: { kind: "tcp", issuerSecret: "i".repeat(40) },
      }),
    ).rejects.toThrow(/runtime listener/);
    await expect(
      new VaultdServer({ runtime: rt }).listen({ runtime: { kind: "tcp", issuerSecret: "short" } }),
    ).rejects.toThrow(/32/);
  });
});

/**
 * F12 (second internal review): without a ceiling that sets filesystem roots, a token's file roots
 * were whatever its caller asked for, and a caller that asked for none got every path the vaultd
 * user can reach. vaultd now refuses to start without a rooted operator ceiling.
 */
describe("the operator ceiling must pin filesystem roots (F12)", () => {
  const env = makeEnv();
  const base = { core: env.core, audit: env.audit };
  const grantWith = (roots?: string[]): Grant => ({
    tool: "*",
    classes: ["read"],
    constraints: roots ? { roots } : {},
  });

  it("createRuntimeApi refuses to start with no ceiling, an empty one, or a grant without roots", () => {
    expect(() => createRuntimeApi(base)).toThrow(/vaultd: refusing to start: there is no operator/);
    expect(() => createRuntimeApi({ ...base, ceiling: [] })).toThrow(GrantError);
    expect(() => createRuntimeApi({ ...base, ceiling: [grantWith()] })).toThrow(
      /sets no filesystem roots/,
    );
    // One rooted grant does not excuse another that is not: the unrooted one is a hole for its tools.
    expect(() => createRuntimeApi({ ...base, ceiling: [grantWith(["/ws"]), grantWith()] })).toThrow(
      /sets no filesystem roots/,
    );
  });

  it("refuses roots that say 'everywhere' or are not absolute paths", () => {
    for (const roots of [["/"], ["//"], ["/./"], ["C:/"], ["C:\\"], ["/ws", "/"]]) {
      expect(rootedCeilingProblem([grantWith(roots)]), roots.join()).toMatch(
        /filesystem root itself/,
      );
    }
    for (const roots of [["ws"], ["./ws"], ["/ws/../etc"], [""], ["/ws\0"]]) {
      expect(rootedCeilingProblem([grantWith(roots)]), roots.join()).toMatch(
        /not a valid absolute/,
      );
    }
    expect(() => createRuntimeApi({ ...base, ceiling: [grantWith(["/"])] })).toThrow(GrantError);
  });

  it("accepts a rooted ceiling, and an empty roots list, which means no file access at all", async () => {
    expect(rootedCeilingProblem(workspaceCeiling(["/ws"]))).toBeUndefined();
    expect(rootedCeilingProblem(workspaceCeiling([]))).toBeUndefined();
    const rt = createRuntimeApi({ ...base, ceiling: workspaceCeiling([]) });
    const { token } = await rt.tokens.issue(request([[grant("fs.read", ["read"])]]));
    expect(
      await rt.gateway.authorize({ id: "c1", tool: "fs.read", args: { path: "/ws/a.txt" } }, token),
    ).toMatchObject({ status: "deny", reason: expect.stringContaining("outside the roots") });
  });

  it("the named opt-out is the only way around it, and only when it is exactly true", () => {
    expect(() => createRuntimeApi({ ...base, unsafeAllowUnrootedCeiling: true })).not.toThrow();
    expect(() =>
      createRuntimeApi({ ...base, unsafeAllowUnrootedCeiling: "yes" as unknown as boolean }),
    ).toThrow(GrantError);
  });

  it("the point: a caller that asks for no roots is held to the operator's, and outside paths are denied", async () => {
    const rt = createRuntimeApi({ ...base, ceiling: workspaceCeiling(["/ws"]) });
    const { token, claims } = await rt.tokens.issue(request([[grant("fs.read", ["read"])]]));
    expect(claims.grants.every((g) => g.constraints.roots?.[0] === "/ws")).toBe(true);
    const read = (path: string) =>
      rt.gateway.authorize({ id: "c1", tool: "fs.read", args: { path } }, token);
    expect(await read("/ws/notes.txt")).toMatchObject({ status: "allow" });
    for (const path of ["/etc/passwd", "/ws/../etc/passwd", "/wsx/a", "/root/.ssh/id_rsa"]) {
      expect(await read(path), path).toMatchObject({ status: "deny" });
    }
    // The opt-out is what a deployment would have had before: the same request reaches anywhere.
    const open = createRuntimeApi({ ...base, unsafeAllowUnrootedCeiling: true });
    const wide = await open.tokens.issue(request([[grant("fs.read", ["read"])]]));
    expect(wide.claims.grants.every((g) => g.constraints.roots === undefined)).toBe(true);
    expect(
      await open.gateway.authorize(
        { id: "c2", tool: "fs.read", args: { path: "/etc/passwd" } },
        wide.token,
      ),
    ).toMatchObject({ status: "allow" });
  });

  it("startVaultd and runVaultd refuse before they build or unlock anything", async () => {
    await expect(
      startVaultd({
        vault: undefined as never,
        runtime: { kind: "tcp" },
      }),
    ).rejects.toThrow(/vaultd: refusing to start/);
    const dir = mkdtempSync(join(tmpdir(), "hv-f12-"));
    try {
      // No vault exists at this path: reaching the unlock step would give another message.
      const start = runVaultd({
        dir: join(dir, "nothing-here"),
        passphrase: "irrelevant",
        onReady: () => undefined,
        signal: new AbortController().signal,
      });
      await expect(start).rejects.toBeInstanceOf(VaultdStartError);
      await expect(start).rejects.toMatchObject({
        reason: "start",
        message: expect.stringContaining("vaultd: refusing to start: there is no operator"),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
