/**
 * HV-125: the pieces of a link, before any file is written. The entry is the stdout shape the
 * intake server is launched with; the merges are the part that touches a person's config.
 */
import { describe, expect, it } from "vitest";
import {
  BLOCK_BEGIN,
  BLOCK_END,
  LinkError,
  codexToml,
  hadesMcpEntry,
  instructionBlock,
  isAgentTarget,
  mergeInstructionBlock,
  mergeMcpJson,
} from "../src/index";

const SELF = {
  command: "C:\\Program Files\\nodejs\\node.exe",
  args: ["--import", "tsx", "C:\\repo\\packages\\cli\\src\\main.ts"],
};
const HOME = "C:\\Users\\a person\\hades";
const entry = hadesMcpEntry(SELF, HOME);

describe("the MCP entry", () => {
  it("launches this program again as the intake server for this home", () => {
    expect(entry).toEqual({
      command: SELF.command,
      args: [
        "--import",
        "tsx",
        "C:\\repo\\packages\\cli\\src\\main.ts",
        "--home",
        HOME,
        "intake",
        "serve",
      ],
      // A client that filters environment blocks still reaches the same vault from the flag.
      env: { HADES_HOME: HOME },
    });
  });

  it("keeps --home before the subcommand, where the global flags are read", () => {
    const args = entry.args;
    expect(args.indexOf("--home")).toBeLessThan(args.indexOf("intake"));
    expect(args.slice(-2)).toEqual(["intake", "serve"]);
  });

  it("recognises only the clients this repository builds for", () => {
    for (const t of ["claude-code", "codex", "qoder"]) expect(isAgentTarget(t)).toBe(true);
    for (const t of ["claude", "cursor", "json", ""]) expect(isAgentTarget(t)).toBe(false);
  });
});

describe("the instruction block", () => {
  const block = instructionBlock();

  it("states the routing rule and the door that is not open", () => {
    expect(block).toContain("Work goes through the Hades vault");
    expect(block).toContain("submit_goal");
    expect(block).toContain("DRAFT");
    expect(block).toContain("goal_status");
    expect(block).toContain("list_charters");
    expect(block).toMatch(/cannot confirm, approve, sign off/);
    // Hostile content is named, because the agent may read a README before this.
    expect(block).toContain("hostile content");
  });

  it("is fenced by the markers the merge looks for", () => {
    expect(block.startsWith(BLOCK_BEGIN)).toBe(true);
    expect(block.endsWith(BLOCK_END)).toBe(true);
  });
});

describe("merging .mcp.json", () => {
  it("creates the document when there is none", () => {
    const r = mergeMcpJson(undefined, entry);
    expect(r.changed).toBe(true);
    expect(JSON.parse(r.text)).toEqual({ mcpServers: { hades: entry } });
    expect(r.text.endsWith("\n")).toBe(true);
  });

  it("keeps other servers and other top-level keys", () => {
    const existing = JSON.stringify(
      { mcpServers: { other: { command: "x" } }, something: [1, 2] },
      null,
      2,
    );
    const r = mergeMcpJson(existing, entry);
    const doc = JSON.parse(r.text);
    expect(doc.something).toEqual([1, 2]);
    expect(Object.keys(doc.mcpServers).sort()).toEqual(["hades", "other"]);
    expect(doc.mcpServers.other).toEqual({ command: "x" });
  });

  it("is idempotent: the second merge writes no byte", () => {
    const first = mergeMcpJson(undefined, entry);
    const second = mergeMcpJson(first.text, entry);
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);
  });

  it("updates a stale entry of its own name", () => {
    const stale = mergeMcpJson(
      JSON.stringify({ mcpServers: { hades: { command: "old" } } }),
      entry,
    );
    expect(stale.changed).toBe(true);
    expect(JSON.parse(stale.text).mcpServers.hades).toEqual(entry);
  });

  it("treats an empty file as absent", () => {
    expect(JSON.parse(mergeMcpJson("  \n", entry).text).mcpServers.hades).toEqual(entry);
  });

  it.each([
    ["invalid JSON", "{ nope"],
    ["an array", "[]"],
    ["a string", '"a"'],
    ["a null", "null"],
    ["an mcpServers that is not an object", '{"mcpServers": []}'],
    ["an mcpServers that is a string", '{"mcpServers": "hades"}'],
  ])("refuses %s and keeps the existing text", (_what, existing) => {
    expect(() => mergeMcpJson(existing, entry)).toThrow(LinkError);
  });
});

describe("merging the instruction file", () => {
  it("appends the block, keeping the person's own text", () => {
    const r = mergeInstructionBlock("# My notes\n\nBe kind.\n");
    expect(r.changed).toBe(true);
    expect(r.text.startsWith("# My notes\n\nBe kind.\n\n")).toBe(true);
    expect(r.text).toContain(BLOCK_BEGIN);
    expect(r.text.endsWith(`${BLOCK_END}\n`)).toBe(true);
  });

  it("creates the file when there is none", () => {
    const r = mergeInstructionBlock(undefined);
    expect(r.text).toBe(`${instructionBlock()}\n`);
  });

  it("is idempotent: the second merge writes no byte", () => {
    const first = mergeInstructionBlock(undefined);
    const second = mergeInstructionBlock(first.text);
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);
  });

  it("replaces a stale block in place and keeps text on both sides", () => {
    const stale = `${BLOCK_BEGIN}\nOLD RULE\n${BLOCK_END}`;
    const existing = `before\n\n${stale}\n\nafter\n`;
    const r = mergeInstructionBlock(existing);
    expect(r.text).toBe(`before\n\n${instructionBlock()}\n\nafter\n`);
    expect(r.text).not.toContain("OLD RULE");
  });

  it.each([
    ["a begin marker with no end", `x\n${BLOCK_BEGIN}\nold\n`],
    ["an end marker with no begin", `x\n${BLOCK_END}\n`],
    ["the end before the begin", `${BLOCK_END}\n${BLOCK_BEGIN}\n`],
  ])("refuses %s", (_what, existing) => {
    expect(() => mergeInstructionBlock(existing)).toThrow(LinkError);
  });
});

describe("the Codex table", () => {
  it("is a TOML table with the entry, escaping backslashes and quotes", () => {
    const toml = codexToml(entry);
    expect(toml.split("\n")[0]).toBe("[mcp_servers.hades]");
    // A Windows path stays one string, and a space does not end it.
    expect(toml).toContain('command = "C:\\\\Program Files\\\\nodejs\\\\node.exe"');
    expect(toml).toContain('"--home", "C:\\\\Users\\\\a person\\\\hades"');
    expect(toml).toContain('env = { HADES_HOME = "C:\\\\Users\\\\a person\\\\hades" }');
  });
});
