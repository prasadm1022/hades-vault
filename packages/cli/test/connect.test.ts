/**
 * HV-125: `hades connect` on throwaway projects. The files it writes belong to the person, so the
 * tests care as much about what it leaves alone as about what it adds.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BLOCK_BEGIN, BLOCK_END } from "@hades/adapters";
import { ExitCode } from "../src";
import { hades, initHome, makeHome, type Home } from "./helpers";

/** What the client is told to run: this program, in the test. */
const SELF = { command: "node", args: ["hades.mjs"] };

let h: Home;
let project: string;
beforeEach(async () => {
  h = makeHome();
  await initHome(h);
  project = mkdtempSync(join(tmpdir(), "hades-connect-"));
});
afterEach(() => {
  // On Windows the vault's sqlite file stays locked for a moment after the command closes it, so
  // removing a throwaway folder can fail with EBUSY. A temp folder is not an assertion: retry, then
  // leave it to the OS. (The repository says Windows is untested; this file still has to run here.)
  const remove = (dir: string): void => {
    for (let i = 0; i < 5; i++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        return;
      } catch {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
  };
  remove(h.home);
  remove(project);
});

const run = (argv: string[]) => hades(h.home, argv, { ctx: { self: SELF } });
const read = (file: string): string => readFileSync(join(project, file), "utf8");
const write = (file: string, text: string): void => writeFileSync(join(project, file), text);

describe("hades connect claude-code", () => {
  it("registers the intake server for this home and writes the rule", async () => {
    const r = await run(["connect", "claude-code", "--project", project]);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(read(".mcp.json"))).toEqual({
      mcpServers: {
        hades: {
          command: "node",
          args: ["hades.mjs", "--home", h.home, "intake", "serve"],
          env: { HADES_HOME: h.home },
        },
      },
    });
    const md = read("CLAUDE.md");
    expect(md).toContain(BLOCK_BEGIN);
    expect(md).toContain(BLOCK_END);
    expect(md).toContain("submit_goal");
    expect(r.out).toContain("wrote");
    expect(r.out).toContain("vaultd is not running");
  });

  it("changes no byte on the second run and says so", async () => {
    expect((await run(["connect", "claude-code", "--project", project])).code).toBe(0);
    const mcp = read(".mcp.json");
    const md = read("CLAUDE.md");
    const again = await run(["connect", "claude-code", "--project", project, "--json"]);
    expect(again.code, again.err).toBe(0);
    expect(read(".mcp.json")).toBe(mcp);
    expect(read("CLAUDE.md")).toBe(md);
    expect(again.json().result).toMatchObject({
      target: "claude-code",
      files: [{ changed: false }, { changed: false }],
    });
    const text = await run(["connect", "claude-code", "--project", project]);
    expect(text.code, text.err).toBe(0);
    expect(text.out).toContain("unchanged");
  });

  it("keeps the person's own text and their other servers", async () => {
    write(".mcp.json", JSON.stringify({ mcpServers: { other: { command: "x" } } }, null, 2));
    write("CLAUDE.md", "# House rules\n\nAlways run the tests.\n");
    expect((await run(["connect", "claude-code", "--project", project])).code).toBe(0);
    const doc = JSON.parse(read(".mcp.json"));
    expect(doc.mcpServers.other).toEqual({ command: "x" });
    expect(doc.mcpServers.hades.command).toBe("node");
    const md = read("CLAUDE.md");
    expect(md.startsWith("# House rules\n\nAlways run the tests.\n\n")).toBe(true);
    expect(md.indexOf(BLOCK_BEGIN)).toBeGreaterThan(md.indexOf("Always run the tests."));
  });

  it("refuses a .mcp.json it cannot read and leaves it alone", async () => {
    write(".mcp.json", "{ nope");
    const r = await run(["connect", "claude-code", "--project", project]);
    expect(r.code).toBe(ExitCode.failure);
    expect(r.err).toContain("not valid JSON");
    expect(read(".mcp.json")).toBe("{ nope");
    // Nothing else was written either: a half-linked project is worse than an unlinked one.
    expect(existsSync(join(project, "CLAUDE.md"))).toBe(false);
  });

  it("refuses a damaged managed block instead of adding a second rule", async () => {
    write("CLAUDE.md", `# Notes\n\n${BLOCK_BEGIN}\nold\n`);
    const before = read("CLAUDE.md");
    const r = await run(["connect", "claude-code", "--project", project]);
    expect(r.code).toBe(ExitCode.failure);
    expect(r.err).toContain("damaged");
    expect(read("CLAUDE.md")).toBe(before);
  });
});

describe("print only", () => {
  it("--print writes nothing and prints the entry", async () => {
    const r = await run(["connect", "claude-code", "--project", project, "--print"]);
    expect(r.code, r.err).toBe(0);
    expect(readdirSync(project)).toEqual([]);
    expect(JSON.parse(r.out).mcpServers.hades.args).toContain("intake");
  });

  it("connect json prints the entry for any client", async () => {
    const r = await run(["connect", "json", "--project", project]);
    expect(r.code, r.err).toBe(0);
    expect(readdirSync(project)).toEqual([]);
    expect(JSON.parse(r.out).mcpServers.hades.env.HADES_HOME).toBe(h.home);
  });
});

describe("the other clients", () => {
  it("Codex gets AGENTS.md and a TOML table, and no .mcp.json", async () => {
    const r = await run(["connect", "codex", "--project", project]);
    expect(r.code, r.err).toBe(0);
    expect(existsSync(join(project, ".mcp.json"))).toBe(false);
    expect(read("AGENTS.md")).toContain("submit_goal");
    expect(r.out).toContain("[mcp_servers.hades]");
    expect(r.out).toContain("config.toml");
  });

  it("Qoder gets the entry and AGENTS.md", async () => {
    const r = await run(["connect", "qoder", "--project", project]);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(read(".mcp.json")).mcpServers.hades.command).toBe("node");
    expect(read("AGENTS.md")).toContain(BLOCK_BEGIN);
    expect(r.out).toContain("paste the entry");
  });
});

describe("refusals", () => {
  it("will not link a home that is not set up", async () => {
    const other = makeHome();
    try {
      const r = await hades(other.home, ["connect", "claude-code", "--project", project], {
        ctx: { self: SELF },
      });
      expect(r.code).toBe(ExitCode.notInitialised);
      expect(readdirSync(project)).toEqual([]);
    } finally {
      other.cleanup();
    }
  });

  // A loop rather than it.each: the cases have different lengths, which it.each types as a
  // union of tuples instead of "an argv list".
  const usage: string[][] = [["connect"], ["connect", "cursor"], ["connect", "json", "extra"]];
  for (const argv of usage) {
    it(`is a usage error: ${argv.join(" ")}`, async () => {
      expect((await run(argv)).code).toBe(ExitCode.usage);
    });
  }

  it("needs a folder to write into", async () => {
    const r = await run(["connect", "claude-code", "--project", join(project, "missing")]);
    expect(r.code).toBe(ExitCode.usage);
    expect(r.err).toContain("no folder");
  });
});
