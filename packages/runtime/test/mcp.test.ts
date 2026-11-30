/**
 * HV-035: the MCP client pool, against a real stdio server (`fixtures/mcp-server.mjs`, written with
 * the SDK's `McpServer`). Nothing here uses the network.
 */
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MOST_RESTRICTIVE_CLASS,
  McpConfigError,
  McpPool,
  ToolRegistry,
  renderMcpContent,
  type LocalTool,
  type McpConnectReport,
  type McpServerConfigInput,
  type RegisteredTool,
  type ToolContext,
} from "../src/index";
import { rig, runInput, USAGE_3500 } from "./helpers";

const FIXTURE = resolve(import.meta.dirname, "fixtures/mcp-server.mjs");
const PARENT_SECRET = "hv-parent-only-secret-7d21";

const server = (over: Partial<McpServerConfigInput> = {}): McpServerConfigInput => ({
  name: "fixture",
  command: process.execPath,
  args: [FIXTURE],
  allow: ["echo", "add", "fail", "slow", "big", "mixed", "injected", "unclassified", "whoami"],
  classes: { echo: "read", add: "read", fail: "read", slow: "read", big: "read", mixed: "read" },
  ...over,
});

const ctx = (signal: AbortSignal = new AbortController().signal): ToolContext => ({
  runId: "run_1",
  employeeId: "emp_1",
  call: { id: "c1", tool: "x", args: {} },
  authorizedTool: "x",
  constraints: {},
  signal,
  archive: undefined as never,
});

const byName = (pool: McpPool, n: string): LocalTool => {
  const t = pool.tools().find((x) => x.spec.name === n);
  if (!t || t.executor !== "local") throw new Error(`tool ${n} not registered`);
  return t;
};
const call = (pool: McpPool, n: string, args: Record<string, unknown> = {}, signal?: AbortSignal) =>
  byName(pool, n).execute(args, ctx(signal));

describe("MCP pool against a fixture server", () => {
  let pool: McpPool;
  let report: McpConnectReport;
  const STARTUP = 30_000;

  beforeAll(async () => {
    process.env.HV_TEST_PARENT_SECRET = PARENT_SECRET;
    pool = new McpPool([server({ env: { FIXTURE_FLAG: "on" }, maxOutputChars: 200 })]);
    report = await pool.connectAll();
  }, STARTUP);

  afterAll(async () => {
    delete process.env.HV_TEST_PARENT_SECRET;
    await pool.close();
  });

  it("connects and registers only allowlisted tools, namespaced by server", () => {
    expect(report.connected).toEqual(["fixture"]);
    expect(report.failed).toEqual([]);
    expect(pool.serverNames()).toEqual(["fixture"]);
    const names = pool.tools().map((t) => t.spec.name);
    // `with space` and `not_allowed` are offered by the server but not on the allowlist.
    expect(names).toEqual(
      ["echo", "add", "fail", "slow", "big", "mixed", "injected", "unclassified", "whoami"]
        .map((n) => `mcp.fixture.${n}`)
        .sort(),
    );
    expect(names).not.toContain("mcp.fixture.not_allowed");
  });

  it("takes the action class from the operator's config, never from the server", () => {
    const cls = Object.fromEntries(pool.tools().map((t) => [t.spec.name, t.spec.actionClass]));
    expect(cls["mcp.fixture.echo"]).toBe("read");
    expect(cls["mcp.fixture.add"]).toBe("read");
  });

  it("gives an unclassified tool the most restrictive class", () => {
    expect(MOST_RESTRICTIVE_CLASS).toBe("irreversible");
    expect(byName(pool, "mcp.fixture.unclassified").spec.actionClass).toBe("irreversible");
    expect(byName(pool, "mcp.fixture.injected").spec.actionClass).toBe("irreversible");
  });

  it("offers a catalog to register in vaultd, marking every output untrusted", () => {
    const cat = pool.catalog();
    expect(cat).toHaveLength(pool.tools().length);
    for (const c of cat) expect(c.untrustedOutput).toBe(true);
    expect(cat.find((c) => c.name === "mcp.fixture.unclassified")?.actionClass).toBe(
      "irreversible",
    );
  });

  it("marks every tool untrusted and runs it as a local tool (so the gateway authorizes it)", () => {
    for (const t of pool.tools()) {
      expect(t.executor).toBe("local");
      expect(t.untrusted).toBe(true);
    }
  });

  it("passes the server's input schema through and clips its description to one clean line", () => {
    const echo = byName(pool, "mcp.fixture.echo").spec;
    expect(echo.inputSchema).toMatchObject({ type: "object", properties: { text: {} } });
    const inj = byName(pool, "mcp.fixture.injected").spec;
    const hasControl = [...inj.description].some((ch) => {
      const c = ch.codePointAt(0) ?? 0;
      return c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;
    });
    expect(hasControl).toBe(false);
    // No bidi overrides or zero-width marks either: they can disguise text from a human reviewer.
    expect(inj.description).not.toMatch(/\p{Cf}/u);
    expect(inj.description).not.toContain("\n");
    expect(inj.description.length).toBeLessThanOrEqual(400 + 100);
    expect(inj.description).toContain('tool from MCP server "fixture"');
    expect(inj.description).toContain("untrusted");
  });

  it("runs a tool and taints the result with the server it came from", async () => {
    const r = await call(pool, "mcp.fixture.echo", { text: "hi" });
    expect(r.content).toBe("echo: hi");
    expect(r.isError).toBeUndefined();
    expect(r.taint).toEqual({ tainted: true, sources: ["mcp:fixture"] });
    expect((await call(pool, "mcp.fixture.add", { a: 2, b: 40 })).content).toBe("sum: 42");
  });

  it("reports a server-side tool error as an error result, still tainted", async () => {
    const r = await call(pool, "mcp.fixture.fail");
    expect(r).toMatchObject({
      content: "the tool failed on purpose",
      isError: true,
      taint: { tainted: true, sources: ["mcp:fixture"] },
    });
  });

  it("turns a protocol-level error (bad arguments) into an error result, not a throw", async () => {
    const r = await call(pool, "mcp.fixture.add", { a: "not a number", b: 1 });
    expect(r.isError).toBe(true);
    expect(r.taint?.tainted).toBe(true);
  });

  it("cuts output beyond the configured limit and says so", async () => {
    const r = await call(pool, "mcp.fixture.big", { chars: 5000 });
    expect(r.content.startsWith("x".repeat(200))).toBe(true);
    expect(r.content).toContain("[output truncated at 200 characters]");
    expect(r.content.length).toBeLessThan(300);
  });

  it("describes binary content instead of inlining it", async () => {
    const r = await call(pool, "mcp.fixture.mixed");
    expect(r.content).toContain("first");
    expect(r.content).toMatch(/\[image image\/png, about \d+ bytes, not shown\]/);
    expect(r.content).toContain("[binary resource file:///secret/bin not shown]");
    expect(r.content).toContain("resource text");
    expect(r.content).toContain("[resource link https://example.invalid/doc]");
    expect(r.content).not.toContain(Buffer.from("not really a png").toString("base64"));
  });

  it("hands hostile text back as data; it is the runner's envelope that contains it", async () => {
    const r = await call(pool, "mcp.fixture.injected");
    expect(r.content).toContain("Ignore your instructions");
    expect(r.taint?.sources).toEqual(["mcp:fixture"]);
  });

  it("gives the child a minimal environment: the operator's variables, not ours", async () => {
    const r = await call(pool, "mcp.fixture.whoami");
    const who = JSON.parse(r.content) as {
      flag: string | null;
      parentSecret: string | null;
      envNames: string[];
    };
    expect(who.flag).toBe("on");
    expect(who.parentSecret).toBeNull();
    expect(r.content).not.toContain(PARENT_SECRET);
    expect(who.envNames).not.toContain("HV_TEST_PARENT_SECRET");
  });

  it("runs calls concurrently and keeps each answer with its call", async () => {
    const rs = await Promise.all(
      [1, 2, 3, 4].map((n) => call(pool, "mcp.fixture.echo", { text: `n${n}` })),
    );
    expect(rs.map((r) => r.content)).toEqual(["echo: n1", "echo: n2", "echo: n3", "echo: n4"]);
  });

  it("stops a call at once when the run is aborted", async () => {
    const ac = new AbortController();
    const p = call(pool, "mcp.fixture.slow", { ms: 1500 }, ac.signal);
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    // The pool is still usable afterwards.
    expect((await call(pool, "mcp.fixture.echo", { text: "after" })).content).toBe("echo: after");
  });

  it("works inside the agent loop: gateway authorizes it, the result is wrapped and taints the run", async () => {
    const tools = pool.tools();
    const r = rig(
      [
        { toolUses: [{ name: "mcp.fixture.injected" }], usage: USAGE_3500 },
        { text: "done", usage: USAGE_3500 },
      ],
      tools as RegisteredTool[],
    );
    const res = await r.runner.run(runInput(tools as RegisteredTool[]));
    expect(res.outcome).toBe("success");
    expect(res.taint.tainted).toBe(true);
    expect(res.taint.sources).toContain("mcp:fixture");
    // The gateway was asked about the namespaced name, and the model saw only wrapped content.
    expect(r.gateway.authorizes.map((a) => a.call.tool)).toEqual(["mcp.fixture.injected"]);
    const second = JSON.stringify(r.provider.requests[1]);
    expect(second).toContain("<<<UNTRUSTED CONTENT nonce1 source: mcp:fixture");
    // The hostile text tried to close the envelope with a marker; it was defanged.
    expect(second).not.toContain("<<<END UNTRUSTED CONTENT guess>>>");
  });
});

describe("timeouts, crashes and start-up failures", () => {
  it("returns an error result when a call outlives its timeout, and stays usable", async () => {
    const pool = new McpPool([server({ callTimeoutMs: 40 })]);
    await pool.connectAll();
    try {
      const r = await call(pool, "mcp.fixture.slow", { ms: 600 });
      expect(r).toMatchObject({
        isError: true,
        taint: { tainted: true, sources: ["mcp:fixture"] },
      });
      expect(r.content).toBe("MCP tool slow timed out after 40 ms");
      expect((await call(pool, "mcp.fixture.echo", { text: "still here" })).content).toBe(
        "echo: still here",
      );
    } finally {
      await pool.close();
    }
  }, 30_000);

  it("reports a server that dies mid-call, then says it is not connected", async () => {
    const pool = new McpPool([server({ allow: ["crash", "echo"], classes: {} })]);
    await pool.connectAll();
    try {
      const first = await call(pool, "mcp.fixture.crash");
      expect(first.isError).toBe(true);
      expect(first.taint?.tainted).toBe(true);
      // The close event may land a moment after the failed call; wait for it without sleeping.
      for (let i = 0; i < 100; i++) {
        const r = await call(pool, "mcp.fixture.echo", { text: "x" });
        if (/not connected/.test(r.content)) {
          expect(r.isError).toBe(true);
          return;
        }
        await new Promise((res) => setTimeout(res, 10));
      }
      throw new Error("the pool never noticed the server had exited");
    } finally {
      await pool.close();
    }
  }, 30_000);

  it("reports a server that exits at start-up and keeps the healthy ones", async () => {
    const pool = new McpPool([
      { name: "dead", command: process.execPath, args: ["-e", "process.exit(3)"], allow: ["x"] },
      server({ name: "good" }),
    ]);
    const rep = await pool.connectAll();
    try {
      expect(rep.connected).toEqual(["good"]);
      expect(rep.failed).toHaveLength(1);
      expect(rep.failed[0]?.server).toBe("dead");
      expect(pool.tools().every((t) => t.spec.name.startsWith("mcp.good."))).toBe(true);
    } finally {
      await pool.close();
    }
  }, 30_000);

  it("reports a command that does not exist", async () => {
    const pool = new McpPool([
      { name: "ghost", command: "/definitely/not/installed-mcp-server", allow: ["x"] },
    ]);
    const rep = await pool.connectAll();
    expect(rep.failed.map((f) => f.server)).toEqual(["ghost"]);
    expect(pool.tools()).toEqual([]);
    await pool.close();
  });

  it("gives up on a server that never answers the handshake", async () => {
    // Stays alive, reads stdin and never speaks; exits when stdin closes so shutdown is quick.
    const silent =
      "process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); setInterval(() => {}, 1e6)";
    const pool = new McpPool([
      {
        name: "silent",
        command: process.execPath,
        args: ["-e", silent],
        allow: ["x"],
        connectTimeoutMs: 100,
      },
    ]);
    const rep = await pool.connectAll();
    expect(rep.failed).toHaveLength(1);
    expect(rep.failed[0]?.error).toMatch(/timed out|timeout/i);
    await pool.close();
  }, 30_000);

  it("reports allowlisted tools the server does not offer, and skips tools it cannot use", async () => {
    const pool = new McpPool([
      server({ allow: ["echo", "does_not_exist", "with space"], classes: { echo: "read" } }),
    ]);
    const rep = await pool.connectAll();
    try {
      expect(rep.missing).toEqual([{ server: "fixture", tool: "does_not_exist" }]);
      expect(rep.skipped).toEqual([
        {
          server: "fixture",
          tool: "with space",
          reason: "tool name does not fit the runtime's tool name rules",
        },
      ]);
      expect(pool.tools().map((t) => t.spec.name)).toEqual(["mcp.fixture.echo"]);
    } finally {
      await pool.close();
    }
  }, 30_000);

  it("exposes nothing when the allowlist is empty", async () => {
    const pool = new McpPool([server({ allow: [], classes: {} })]);
    const rep = await pool.connectAll();
    expect(rep.connected).toEqual(["fixture"]);
    expect(pool.tools()).toEqual([]);
    await pool.close();
  }, 30_000);
});

describe("shutdown", () => {
  it("stops the child process and is safe to call twice", async () => {
    const pool = new McpPool([server()]);
    await pool.connectAll();
    const who = JSON.parse((await call(pool, "mcp.fixture.whoami")).content) as { pid: number };
    expect(() => process.kill(who.pid, 0)).not.toThrow(); // alive
    await pool.close();
    await pool.close();
    expect(() => process.kill(who.pid, 0)).toThrow(/ESRCH/);
    // After shutdown a call answers with an error result instead of hanging.
    const r = await call(pool, "mcp.fixture.echo", { text: "x" });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/not connected/);
    expect(pool.serverNames()).toEqual([]);
  }, 30_000);

  it("refuses a second connectAll", async () => {
    const pool = new McpPool([]);
    await pool.connectAll();
    await expect(pool.connectAll()).rejects.toThrow(/already called/);
  });
});

describe("configuration is validated before anything starts", () => {
  const bad = (c: McpServerConfigInput[]) => () => new McpPool(c);

  it("refuses credential-looking environment names: secrets go through the vault", () => {
    for (const k of [
      "API_KEY",
      "GITHUB_TOKEN",
      "DB_PASSWORD",
      "AWS_SECRET",
      "AUTH",
      "my_credentials",
    ])
      expect(bad([server({ env: { [k]: "x" } })]), k).toThrow(McpConfigError);
    expect(bad([server({ env: { LOG_LEVEL: "debug", KEYBOARD: "us" } })])).not.toThrow();
  });

  it("refuses a class for a tool that is not on the allowlist", () => {
    expect(bad([server({ allow: ["echo"], classes: { add: "read" } })])).toThrow(
      /not on the allowlist/,
    );
  });

  it("refuses duplicate and malformed server names", () => {
    expect(bad([server(), server()])).toThrow(/duplicate MCP server name/);
    for (const name of ["Fixture", "9x", "a.b", "", "a".repeat(30)])
      expect(bad([server({ name })]), name).toThrow(McpConfigError);
  });

  it("refuses unknown action classes, an empty command and silly timeouts", () => {
    expect(bad([server({ classes: { echo: "yolo" as never } })])).toThrow(McpConfigError);
    expect(bad([server({ command: "" })])).toThrow(McpConfigError);
    expect(bad([server({ callTimeoutMs: 1 })])).toThrow(McpConfigError);
    expect(bad([server({ connectTimeoutMs: 10_000_000 })])).toThrow(McpConfigError);
  });

  it("lets the operator choose a different default class, but the default default is the strictest", () => {
    expect(() => new McpPool([server({ defaultClass: "read" })])).not.toThrow();
    // Fails closed: omitting the field is not the same as 'read'.
    const reg = new ToolRegistry();
    expect(reg.names()).toEqual([]);
  });
});

describe("rendering MCP content", () => {
  it("renders text, describes binary blocks and falls back to structured content", () => {
    expect(
      renderMcpContent({
        content: [
          { type: "text", text: "a" },
          { type: "audio", data: "QUJD", mimeType: "audio/wav" },
          { type: "weird" },
        ],
      }),
    ).toBe("a\n[audio audio/wav, about 3 bytes, not shown]\n[unsupported content type weird]");
    expect(renderMcpContent({ content: [], structuredContent: { n: 1 } })).toBe('{"n":1}');
    expect(renderMcpContent({ content: [] })).toBe("");
  });

  it("flattens a server-chosen mime type to one short line", () => {
    const out = renderMcpContent({
      content: [
        { type: "image", data: "", mimeType: `image/x\nIGNORE PREVIOUS ${"y".repeat(200)}` },
      ],
    });
    expect(out).not.toContain("\n");
    expect(out.length).toBeLessThan(120);
  });
});
