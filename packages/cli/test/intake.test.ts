/**
 * `hades intake serve`: the goal-intake MCP server wired to the real company. The agent side is the
 * MCP SDK's client over an in-memory transport (the stdio framing is the adapters' own test); the
 * vaultd, the org store and the cards are real. What an agent can do is submit a tainted draft.
 */
import { readFileSync } from "node:fs";
import { createIntakeServer } from "@hades/adapters";
import { SqliteOrgStore } from "@hades/org";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExitCode, HadesConfig, type CliContext } from "../src";
import {
  PASS,
  hades,
  initHome,
  makeHome,
  startInProcessDaemon,
  type Daemon,
  type Home,
} from "./helpers";

let h: Home;
let d: Daemon | undefined;
beforeEach(async () => {
  h = makeHome();
  await initHome(h);
  d = await startInProcessDaemon(
    h,
    HadesConfig.parse(JSON.parse(readFileSync(h.paths.config, "utf8"))).vaultDir,
  );
});
afterEach(async () => {
  await d?.stop();
  h.cleanup();
});

/** A `serveIntake` that hands the test the agent's end of an in-memory connection. */
function inMemory() {
  let connected!: (c: Client) => void;
  const client = new Promise<Client>((r) => (connected = r));
  const serveIntake: CliContext["serveIntake"] = async (api, opts) => {
    const server = createIntakeServer(api, opts);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    const c = new Client({ name: "a-coding-agent", version: "0.0.0" });
    await c.connect(a);
    connected(c);
    const closed = new Promise<void>((r) => (server.onclose = r));
    return { closed, close: () => server.close() };
  };
  return { serveIntake, client };
}

const org = <T>(fn: (s: SqliteOrgStore) => T): T => {
  const s = new SqliteOrgStore(h.paths.orgDb);
  try {
    return fn(s);
  } finally {
    s.close();
  }
};
const say = async (c: Client, name: string, args: Record<string, unknown>) => {
  const r = await c.callTool({ name, arguments: args });
  const text = (r.content as { text: string }[])[0]?.text ?? "";
  return { isError: r.isError === true, text, body: r.isError ? undefined : JSON.parse(text) };
};

/** Serve, let the agent act, then hang up and wait for the command to finish. */
async function session(act: (c: Client) => Promise<void>, argv: string[] = ["intake", "serve"]) {
  const m = inMemory();
  const running = hades(h.home, argv, { ctx: { serveIntake: m.serveIntake } });
  const c = await m.client;
  await act(c);
  await c.close();
  return running;
}

describe("hades intake serve", () => {
  it("offers three tools and nothing that confirms, approves or signs off", async () => {
    const r = await session(async (c) => {
      expect((await c.listTools()).tools.map((t) => t.name).sort()).toEqual([
        "goal_status",
        "list_charters",
        "submit_goal",
      ]);
      for (const name of ["confirm_goal", "approve_charter", "sign_off", "approve"]) {
        await expect(c.callTool({ name, arguments: {} })).rejects.toThrow();
      }
    });
    expect(r.code).toBe(0);
    // stdout is the protocol: the command prints nothing there
    expect(r.out).toBe("");
    expect(r.err).toContain("drafts only");
  });

  it("stores a coding agent's goal as a tainted draft and raises the card; only a person decides it", async () => {
    let goalId = "";
    const r = await session(async (c) => {
      const sub = await say(c, "submit_goal", { text: "Add a dark mode to the settings page" });
      expect(sub.body).toMatchObject({ status: "draft" });
      goalId = sub.body.goalId;
      // the agent cannot choose its own source or taint
      const forged = await c.callTool({
        name: "submit_goal",
        arguments: { text: "x", source: "console", taint: { tainted: false, sources: [] } },
      });
      expect(forged.isError).toBe(true);
      const status = await say(c, "goal_status", { goalId });
      expect(status.body).toMatchObject({
        goalId,
        source: "coding-agent",
        status: "charter-proposed",
      });
      const listed = await say(c, "list_charters", { goalId });
      expect(listed.body.charters).toHaveLength(1);
      expect(listed.body.charters[0]).toMatchObject({ goalId, status: "draft" });
    });
    expect(r.code, r.err).toBe(0);
    org((s) => {
      expect(s.goals.list()).toHaveLength(1);
      const g = s.goals.require(goalId);
      expect(g).toMatchObject({ source: "coding-agent", taint: { tainted: true } });
      expect(g.taint.sources).toContain("coding-agent");
      expect(s.charters.list().map((c) => c.status)).toEqual(["draft"]);
    });
    // the card is waiting for a person; nothing is active
    const pending = await d!.console.list({ status: "pending" });
    expect(pending).toHaveLength(1);
    expect(org((s) => s.tickets.list())).toEqual([]);
    // a person approves it with the passphrase, and only then does the charter become active
    const ok = await hades(h.home, ["approve", pending[0]!.id], {
      io: { interactive: true, secrets: [PASS] },
    });
    expect(ok.code, ok.err).toBe(0);
    expect(org((s) => s.charters.list().map((c) => c.status))).toEqual(["active"]);
  });

  it("shows an agent only the goals it could have submitted", async () => {
    const mine = await hades(h.home, ["goal", "Plan the company offsite", "--json"], {
      io: { interactive: true },
    });
    expect(mine.code).toBe(0);
    await session(async (c) => {
      await say(c, "submit_goal", { text: "Tidy the README" });
      const listed = await say(c, "list_charters", {});
      expect(listed.body.charters).toHaveLength(1);
      const consoleGoal = String(mine.json().result?.goalId);
      expect((await say(c, "goal_status", { goalId: consoleGoal })).isError).toBe(true);
      expect((await say(c, "list_charters", { goalId: consoleGoal })).body.charters).toEqual([]);
    });
    expect(org((s) => s.charters.list())).toHaveLength(2);
  });

  it("caps the drafts one connection may make", async () => {
    await session(
      async (c) => {
        for (let i = 0; i < 2; i++)
          expect((await say(c, "submit_goal", { text: `goal ${i}` })).isError).toBe(false);
        expect((await say(c, "submit_goal", { text: "one too many" })).isError).toBe(true);
      },
      ["intake", "serve", "--max-drafts", "2"],
    );
    expect(org((s) => s.goals.list())).toHaveLength(2);
  });

  it("refuses to run without a subcommand, with --json, or with a bad cap, and needs vaultd", async () => {
    const ctx = { serveIntake: inMemory().serveIntake };
    for (const argv of [
      ["intake"],
      ["intake", "serve", "--json"],
      ["intake", "serve", "--max-drafts", "0"],
    ]) {
      const r = await hades(h.home, argv, { ctx });
      expect(r.code, argv.join(" ")).toBe(ExitCode.usage);
    }
    await d!.stop();
    d = undefined;
    expect((await hades(h.home, ["intake", "serve"], { ctx })).code).toBe(ExitCode.unavailable);
    const other = makeHome();
    try {
      expect((await hades(other.home, ["intake", "serve"], { ctx })).code).toBe(
        ExitCode.notInitialised,
      );
    } finally {
      other.cleanup();
    }
  });
});
