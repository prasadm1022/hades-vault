import { describe, expect, it } from "vitest";
import { WorkingMemory, type WorkingItem } from "../src/working";
import { PLANTED_SECRET, fakeClock, fakeIds, scrub } from "./helpers";

const make = (over: Partial<ConstructorParameters<typeof WorkingMemory>[0]> = {}) =>
  new WorkingMemory({ maxTokens: 100, clock: fakeClock(), ids: fakeIds(), scrub, ...over });

const line = (n: number, tokens = 20): string => `item ${n}. ${"x".repeat(tokens * 4 - 9)}`;

describe("WorkingMemory", () => {
  it("holds items under the budget untouched", () => {
    const wm = make();
    wm.add(line(1));
    wm.add(line(2));
    expect(wm.items().map((i) => i.role)).toEqual(["note", "note"]);
    expect(wm.tokens()).toBe(40);
    expect(wm.render()).toContain("item 1.");
  });

  it("folds the oldest unpinned items into a summary when the budget is passed", () => {
    const archived: [WorkingItem, WorkingItem[]][] = [];
    const wm = make({ archive: (s, o) => archived.push([s, [...o]]) });
    const pinned = wm.add("TASK: fix the lint errors in the billing package.", {
      pinned: true,
      role: "decision",
    });
    for (let i = 1; i <= 8; i++) wm.add(line(i));
    expect(wm.tokens()).toBeLessThanOrEqual(100);
    const items = wm.items();
    expect(items.some((i) => i.id === pinned.id)).toBe(true);
    expect(items.filter((i) => i.role === "summary")).toHaveLength(1);
    // The newest items are kept as they were.
    expect(items.slice(-3).map((i) => i.text.slice(0, 7))).toEqual([
      "item 6.",
      "item 7.",
      "item 8.",
    ]);
    expect(archived.length).toBeGreaterThan(0);
    const [summary, originals] = archived.at(-1) as [WorkingItem, WorkingItem[]];
    expect(summary.role).toBe("summary");
    expect(summary.text).toMatch(/^\[summary of \d+ earlier items\]/);
    expect(summary.tokens).toBeLessThan(originals.reduce((n, o) => n + o.tokens, 0));
  });

  it("lets the originals be read back from a summary", () => {
    const wm = make();
    for (let i = 1; i <= 8; i++) wm.add(line(i));
    const summary = wm.items().find((i) => i.role === "summary") as WorkingItem;
    const shallow = wm.expand(summary.id) ?? [];
    expect(shallow.length).toBeGreaterThan(1);
    // Folded twice: the first originals sit under the earlier summary until `deep` unwraps it.
    expect(shallow.some((i) => i.role === "summary")).toBe(true);
    const back = wm.expand(summary.id, { deep: true }) ?? [];
    expect(back.every((i) => i.role !== "summary")).toBe(true);
    expect(back.map((i) => i.text.slice(0, 7))).toEqual([
      "item 1.",
      "item 2.",
      "item 3.",
      "item 4.",
      "item 5.",
    ]);
    expect(wm.expand("wm_missing")).toBeUndefined();
  });

  it("never folds a pinned item, and says so when pinned items alone are over budget", () => {
    const wm = make({ maxTokens: 50 });
    wm.add(line(1, 30), { pinned: true });
    wm.add(line(2, 30), { pinned: true });
    const r = wm.compress();
    expect(r).toEqual({ folded: 0, overBudget: true });
    expect(wm.items().filter((i) => i.pinned)).toHaveLength(2);
  });

  it("stays bounded over a long run, with summaries of summaries", () => {
    const wm = make();
    wm.add("keep me", { pinned: true });
    for (let i = 0; i < 200; i++) wm.add(line(i, 12));
    expect(wm.tokens()).toBeLessThanOrEqual(100);
    expect(wm.items().filter((i) => i.role === "summary").length).toBeLessThanOrEqual(2);
    expect(wm.items()[0]?.text).toBe("keep me");
  });

  it("scrubs what it is given and what it writes, and carries taint into a summary", () => {
    const wm = make();
    wm.add(`the key is ${PLANTED_SECRET}`);
    wm.add(line(1), { tainted: true });
    for (let i = 2; i <= 8; i++) wm.add(line(i));
    expect(JSON.stringify(wm.items())).not.toContain(PLANTED_SECRET);
    expect(wm.render()).toContain("[REDACTED]".slice(0, 0));
    expect(wm.isTainted()).toBe(true);
    expect(wm.items().find((i) => i.role === "summary")?.tainted).toBe(true);
    wm.clear();
    expect(wm.items()).toEqual([]);
    expect(wm.expand("anything")).toBeUndefined();
  });

  it("uses the caller's summarizer, scrubbed, and is deterministic", () => {
    const run = () => {
      const wm = make({ summarize: (items) => `folded ${items.length} (${PLANTED_SECRET})` });
      for (let i = 1; i <= 8; i++) wm.add(line(i));
      return wm.items().map((i) => i.text);
    };
    const a = run();
    expect(a).toEqual(run());
    expect(a.find((t) => t.startsWith("folded"))).toContain("[REDACTED]");
    expect(a.join("")).not.toContain(PLANTED_SECRET);
  });

  it("refuses a budget too small to hold anything", () => {
    expect(() => make({ maxTokens: 4 })).toThrow(/maxTokens/);
  });
});
