import type { RuntimeMemoryStore } from "@hades/runtime";
import { describe, expect, it } from "vitest";
import { docIdForKey, toRuntimeMemory } from "../src/runtime";
import { PLANTED_SECRET, rig } from "./helpers";

const who = (employeeId: string, runId = "run_1") => ({ employeeId, runId });

describe("runtime memory adapter", () => {
  it("fits the runtime's MemoryStore", () => {
    const { graph } = rig();
    const store: RuntimeMemoryStore = toRuntimeMemory(graph);
    expect(typeof store.read).toBe("function");
  });

  it("saves a note and reads it back by key and by words", async () => {
    const { graph } = rig();
    const mem = toRuntimeMemory(graph);
    const { key } = await mem.write(
      { key: "billing-tips", text: "Run the formatter before the linter.", tags: ["lint"] },
      who("emp_1"),
    );
    expect(key).toBe("billing-tips");
    const byKey = await mem.read({ key: "billing-tips", limit: 5 }, who("emp_1"));
    expect(byKey).toMatchObject([
      { key: "billing-tips", text: "Run the formatter before the linter.", tags: ["lint"] },
    ]);
    const byWords = await mem.read({ query: "linter formatter", limit: 5 }, who("emp_1"));
    expect(byWords.map((r) => r.key)).toEqual(["billing-tips"]);
    expect(await mem.read({ key: "nope", limit: 5 }, who("emp_1"))).toEqual([]);
    expect(await mem.read({ limit: 5 }, who("emp_1"))).toEqual([]);
    expect(await mem.read({ query: "zzzz", limit: 5 }, who("emp_1"))).toEqual([]);
  });

  it("keeps notes private to the employee who wrote them, and refuses an overwrite from another", async () => {
    const { graph } = rig();
    const mem = toRuntimeMemory(graph);
    await mem.write({ key: "plan", text: "my plan for the quarter" }, who("emp_1"));
    expect(await mem.read({ key: "plan", limit: 5 }, who("emp_2"))).toEqual([]);
    expect(await mem.read({ query: "plan quarter", limit: 5 }, who("emp_2"))).toEqual([]);
    await expect(mem.write({ key: "plan", text: "hijacked" }, who("emp_2"))).rejects.toMatchObject({
      code: "forbidden",
    });
    await mem.write({ key: "plan", text: "my revised plan" }, who("emp_1", "run_9"));
    expect((await mem.read({ key: "plan", limit: 5 }, who("emp_1")))[0]?.text).toBe(
      "my revised plan",
    );
  });

  it("returns the taint of anything that came from outside, and marks writes from a tainted run", async () => {
    const { graph } = rig();
    await graph.putDoc({
      id: "fact_web",
      kind: "fact",
      text: "The vendor says its API is stable.",
      taint: { tainted: true, sources: ["web:vendor.example"] },
    });
    const mem = toRuntimeMemory(graph, {
      taintOfRun: (runId) =>
        runId === "run_t" ? { tainted: true, sources: ["web:evil.example"] } : undefined,
    });
    const read = await mem.read({ query: "vendor api", limit: 5 }, who("emp_1"));
    expect(read[0]?.taint).toEqual({ tainted: true, sources: ["web:vendor.example"] });
    await mem.write(
      { key: "from-tainted", text: "Use the other registry." },
      who("emp_1", "run_t"),
    );
    await mem.write({ key: "from-clean", text: "Use the usual registry." }, who("emp_1", "run_c"));
    expect(
      (await mem.read({ key: "from-tainted", limit: 1 }, who("emp_1")))[0]?.taint?.tainted,
    ).toBe(true);
    expect(
      (await mem.read({ key: "from-clean", limit: 1 }, who("emp_1")))[0]?.taint,
    ).toBeUndefined();
  });

  it("turns any key into a safe document id and cannot be pointed at an episode", async () => {
    const { graph } = rig();
    const mem = toRuntimeMemory(graph);
    expect(docIdForKey("plain-key")).toBe("note:plain-key");
    expect(docIdForKey("episode:run_1")).toMatch(/^note:k_[0-9a-f]{24}$/);
    expect(docIdForKey("has spaces & symbols!")).toMatch(/^note:k_[0-9a-f]{24}$/);
    const { key } = await mem.write(
      { key: "has spaces & symbols!", text: "odd key" },
      who("emp_1"),
    );
    expect(key).toBe("has spaces & symbols!");
    expect(
      (await mem.read({ key: "has spaces & symbols!", limit: 1 }, who("emp_1")))[0]?.text,
    ).toBe("odd key");
    await graph.putDoc({
      id: "episode:run_1",
      kind: "episode",
      scope: "private",
      owner: "emp_2",
      text: "someone else's episode",
    });
    await mem.write({ key: "episode:run_1", text: "attempt" }, who("emp_1"));
    expect(graph.getDoc("episode:run_1", "emp_2")?.text).toBe("someone else's episode");
  });

  it("scrubs what a run writes and makes a key when none is given", async () => {
    const { graph } = rig();
    const mem = toRuntimeMemory(graph);
    const { key } = await mem.write({ text: `remember ${PLANTED_SECRET}` }, who("emp_1", "run_77"));
    expect(key).toMatch(/^run_77-/);
    const r = await mem.read({ key, limit: 1 }, who("emp_1"));
    expect(r[0]?.text).toBe("remember [REDACTED]");
  });
});
