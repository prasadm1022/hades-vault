/**
 * `hades intake serve` as a real child process on real stdio: the way a coding agent launches an MCP
 * server. The vaultd is the test's own (in this process, found through the home's state file); the
 * child is this repository's CLI, never a coding agent's. Checks that stdout carries the protocol
 * and nothing else, and that the process ends when the client closes stdin.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteOrgStore } from "@hades/org";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HadesConfig } from "../src";
import { initHome, makeHome, startInProcessDaemon, type Daemon, type Home } from "./helpers";

const here = dirname(fileURLToPath(import.meta.url));
const MAIN = resolve(here, "../src/main.ts");
const ROOT = resolve(here, "../../..");

let h: Home;
let d: Daemon;
beforeEach(async () => {
  h = makeHome();
  await initHome(h);
  d = await startInProcessDaemon(
    h,
    HadesConfig.parse(JSON.parse(readFileSync(h.paths.config, "utf8"))).vaultDir,
  );
});
afterEach(async () => {
  await d.stop();
  h.cleanup();
});

/** The few fields of the server's replies this test reads. */
interface Reply {
  result?: {
    serverInfo: { name: string };
    tools: { name: string }[];
    content: { text: string }[];
  };
}

describe("hades intake serve on real stdio", () => {
  it("speaks MCP on stdout only, makes a tainted draft, and ends when stdin closes", async () => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", MAIN, "--home", h.home, "intake", "serve"],
      {
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? "", NODE_NO_WARNINGS: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const lines: string[] = [];
    const waiting = new Map<number, (m: Record<string, unknown>) => void>();
    let buf = "";
    let err = "";
    child.stdout.on("data", (b: Buffer) => {
      buf += b.toString("utf8");
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        lines.push(line);
        const m = JSON.parse(line) as { id?: number };
        if (typeof m.id === "number") waiting.get(m.id)?.(m as Record<string, unknown>);
      }
    });
    child.stderr.on("data", (b: Buffer) => (err += b.toString("utf8")));
    const closed = new Promise<number>((r) => child.on("close", (code) => r(code ?? -1)));
    const killer = setTimeout(() => child.kill("SIGKILL"), 25_000);
    const call = (id: number, method: string, params: Record<string, unknown>) =>
      new Promise<Reply>((resolveReply) => {
        waiting.set(id, resolveReply as never);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    try {
      const init = await call(1, "initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "a-coding-agent", version: "0.0.0" },
      });
      expect(init.result?.serverInfo.name).toBe("hades-intake");
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      );
      const list = await call(2, "tools/list", {});
      expect((list.result?.tools ?? []).map((t) => t.name).sort()).toEqual([
        "goal_status",
        "list_charters",
        "submit_goal",
      ]);
      const sub = await call(3, "tools/call", {
        name: "submit_goal",
        arguments: { text: "Add a dark mode to the settings page" },
      });
      expect(JSON.parse(sub.result?.content[0]?.text ?? "{}")).toMatchObject({ status: "draft" });
      child.stdin.end(); // the agent hangs up
      expect(await closed).toBe(0);
    } finally {
      clearTimeout(killer);
      child.kill("SIGKILL");
    }
    // stdout held JSON-RPC and nothing else
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const l of lines) expect(JSON.parse(l)).toMatchObject({ jsonrpc: "2.0" });
    expect(err).toContain("drafts only");
    const s = new SqliteOrgStore(h.paths.orgDb);
    try {
      expect(s.goals.list()).toMatchObject([{ source: "coding-agent", taint: { tainted: true } }]);
    } finally {
      s.close();
    }
    expect(await d.console.list({ status: "pending" })).toHaveLength(1);
  }, 40_000);
});
