/** HV-033: reversible context compaction, the archive, and the search tool. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Message, Taint } from "@hades/schemas";
import {
  ContextArchive,
  compactMessages,
  createArchiveTool,
  defaultSummarizer,
  estimateMessagesTokens,
  expandArchive,
  parseStub,
  type CompactOptions,
  type ToolContext,
} from "../src/index";
import { FakeClock, SeqIds } from "./helpers";

const text = (role: Message["role"], t: string): Message => ({
  role,
  content: [{ type: "text", text: t }],
});

/** A task message, then `turns` tool round trips whose results are `size` characters long. */
function convo(turns: number, size = 400, taintedTurn?: number, idPrefix = "t"): Message[] {
  const msgs: Message[] = [text("user", "Original task: audit the repository.")];
  for (let i = 1; i <= turns; i++) {
    msgs.push({
      role: "assistant",
      content: [
        { type: "text", text: `Looking at file ${i}.` },
        { type: "tool_use", id: `${idPrefix}${i}`, name: "fs.read", input: { path: `f${i}.txt` } },
      ],
    });
    const taint: Taint | undefined =
      i === taintedTurn ? { tainted: true, sources: ["web:evil.example"] } : undefined;
    msgs.push({
      role: "user",
      content: [
        {
          type: "tool_result",
          toolUseId: `${idPrefix}${i}`,
          content: `result ${i}: ${"x".repeat(size)}`,
          isError: false,
          ...(taint ? { taint } : {}),
        },
      ],
    });
  }
  return msgs;
}

function setup(over: Partial<CompactOptions> = {}) {
  const archive = new ContextArchive();
  const ids = new SeqIds();
  const clock = new FakeClock();
  const opts: CompactOptions = {
    budgetTokens: 600,
    archive,
    newId: () => ids.next("arc"),
    now: () => clock.now(),
    ...over,
  };
  return { archive, opts };
}

const ctxFor = (archive: ContextArchive): ToolContext => ({
  runId: "run_1",
  employeeId: "emp_1",
  call: { id: "c1", tool: "search_archive", args: {} },
  authorizedTool: "search_archive",
  constraints: {},
  signal: new AbortController().signal,
  archive,
});

/** True when no tool_result in `msgs` answers a tool_use that is not also in `msgs`. */
function noOrphans(msgs: readonly Message[]): boolean {
  const uses = new Set<string>();
  for (const m of msgs) for (const b of m.content) if (b.type === "tool_use") uses.add(b.id);
  for (const m of msgs)
    for (const b of m.content) if (b.type === "tool_result" && !uses.has(b.toolUseId)) return false;
  return true;
}

describe("compaction", () => {
  it("leaves a conversation that fits exactly as it was", async () => {
    const msgs = convo(2, 10);
    const { opts } = setup({ budgetTokens: 10_000 });
    const r = await compactMessages(msgs, opts);
    expect(r.compacted).toBe(false);
    expect(r.messages).toBe(msgs);
    expect(r.fits).toBe(true);
    expect(r.tokensBefore).toBe(r.tokensAfter);
  });

  it("moves old turns into the archive and puts the originals back exactly (lossless)", async () => {
    const msgs = convo(10);
    const original = structuredClone(msgs);
    const { archive, opts } = setup();
    const r = await compactMessages(msgs, opts);
    expect(r.compacted).toBe(true);
    expect(r.archiveId).toBe("arc_1");
    expect(r.messages.length).toBeLessThan(msgs.length);
    expect(expandArchive(r.messages, archive)).toEqual(original);
    expect(msgs).toEqual(original); // the input was not modified
  });

  it("keeps the task first, a stub second, and the recent tail verbatim", async () => {
    const msgs = convo(10);
    const { opts } = setup();
    const r = await compactMessages(msgs, opts);
    expect(r.messages[0]).toBe(msgs[0]);
    expect(parseStub(r.messages[1])).toEqual(["arc_1"]);
    const tail = r.messages.slice(2);
    expect(tail).toEqual(msgs.slice(msgs.length - tail.length));
    expect(tail.length).toBeGreaterThan(0);
  });

  it("respects the token budget", async () => {
    for (const budget of [300, 600, 1200, 2500]) {
      const msgs = convo(14);
      const { opts } = setup({ budgetTokens: budget });
      const r = await compactMessages(msgs, opts);
      if (r.tokensBefore <= budget) continue;
      expect(r.fits, `budget ${budget}`).toBe(true);
      expect(r.tokensAfter, `budget ${budget}`).toBeLessThanOrEqual(budget);
      expect(estimateMessagesTokens(r.messages), `budget ${budget}`).toBeLessThanOrEqual(budget);
    }
  });

  it("counts tokens spent outside the messages against the budget", async () => {
    const msgs = convo(8, 100);
    const without = await compactMessages(msgs, setup({ budgetTokens: 2000 }).opts);
    const withFixed = await compactMessages(
      msgs,
      setup({ budgetTokens: 2000, fixedTokens: 1700 }).opts,
    );
    expect(without.compacted).toBe(false);
    expect(withFixed.compacted).toBe(true);
    expect(withFixed.tokensAfter).toBeLessThanOrEqual(2000);
  });

  it("compacts down to the target ratio so the next turn does not trigger it again", async () => {
    const msgs = convo(20);
    const { opts } = setup({ budgetTokens: 1000, targetRatio: 0.5, keepRecent: 2 });
    const r = await compactMessages(msgs, opts);
    expect(r.compacted).toBe(true);
    expect(r.tokensAfter).toBeLessThanOrEqual(520); // the target of 500, plus a little for the stub's estimate
    expect(r.tokensAfter).toBeGreaterThan(300); // it archives only as much as needed
    // One more turn fits inside the headroom, so no second compaction happens.
    const next = [...r.messages, ...convo(1, 400, undefined, "n").slice(1)];
    expect((await compactMessages(next, opts)).compacted).toBe(false);
  });

  it("never splits a tool call from its result", async () => {
    for (let n = 3; n <= 12; n++) {
      const r = await compactMessages(convo(n), setup({ budgetTokens: 450 }).opts);
      expect(noOrphans(r.messages), `${n} turns`).toBe(true);
    }
  });

  it("compacts again later: the stub grows and everything still comes back", async () => {
    const original = convo(24);
    const { archive, opts } = setup({ budgetTokens: 900 });
    const first = await compactMessages(original.slice(0, 17), opts);
    expect(first.compacted).toBe(true);
    const grown = [...first.messages, ...original.slice(17)];
    const second = await compactMessages(grown, opts);
    expect(second.compacted).toBe(true);
    const ids = parseStub(second.messages[1]);
    expect(ids?.length).toBeGreaterThanOrEqual(2);
    expect(ids?.[0]).toBe("arc_1");
    expect(archive.size).toBe(ids?.length);
    expect(expandArchive(second.messages, archive)).toEqual(original);
  });

  it("reports when even the minimum conversation does not fit, and still archives what it can", async () => {
    const msgs = [text("user", "z".repeat(8000)), ...convo(5).slice(1)];
    const r = await compactMessages(msgs, setup({ budgetTokens: 500 }).opts);
    expect(r.fits).toBe(false);
    expect(r.compacted).toBe(true);
    expect(r.messages[0]).toBe(msgs[0]);
  });

  it("does nothing to a conversation too short to archive and says it does not fit", async () => {
    const msgs = [text("user", "a".repeat(8000)), text("assistant", "b")];
    const r = await compactMessages(msgs, setup({ budgetTokens: 100 }).opts);
    expect(r.compacted).toBe(false);
    expect(r.fits).toBe(false);
  });

  it("uses the injected summariser, with the previous summary on the second pass", async () => {
    const seen: (string | undefined)[] = [];
    const summarize = (m: Message[], c: { archiveId: string; previousSummary?: string }) => {
      seen.push(c.previousSummary);
      return `summary of ${m.length} messages in ${c.archiveId}`;
    };
    const { archive, opts } = setup({ budgetTokens: 700, summarize });
    const first = await compactMessages(convo(14), opts);
    expect(archive.get("arc_1")?.summary).toMatch(/^summary of \d+ messages in arc_1$/);
    const grown = [...first.messages, ...convo(14, 400, undefined, "n").slice(1)];
    expect((await compactMessages(grown, opts)).compacted).toBe(true);
    expect(seen[0]).toBeUndefined();
    expect(seen[1]).toMatch(/^summary of/);
  });

  it("default summary states counts and tool names, never message content", () => {
    const s = defaultSummarizer(convo(3, 50, 2), { archiveId: "arc_9" }) as string;
    expect(s).toContain("fs.read x3");
    expect(s).not.toContain("result 1");
    expect(s).not.toContain("audit the repository");
  });

  it("refuses to reuse an archive id", () => {
    const a = new ContextArchive();
    a.add({ id: "x", messages: [], summary: "", archivedAt: "t" });
    expect(() => a.add({ id: "x", messages: [], summary: "", archivedAt: "t" })).toThrow(
      /already used/,
    );
  });

  it("does not treat ordinary messages as stubs", () => {
    expect(parseStub(undefined)).toBeUndefined();
    expect(parseStub(text("user", "[COMPACTED CONTEXT ids=a]"))).toBeUndefined(); // no newline: not a stub
    expect(parseStub(text("assistant", "[COMPACTED CONTEXT ids=a]\nbody"))).toBeUndefined();
    expect(parseStub(text("user", "[COMPACTED CONTEXT ids=a,b]\nbody"))).toEqual(["a", "b"]);
  });

  it("expanding a conversation that was never compacted returns a copy of it", () => {
    const msgs = convo(2);
    const out = expandArchive(msgs, new ContextArchive());
    expect(out).toEqual(msgs);
    expect(out).not.toBe(msgs);
  });

  it("fails loudly when the archive lacks a segment the stub names", () => {
    const stub = text("user", "[COMPACTED CONTEXT ids=gone]\nx");
    expect(() => expandArchive([text("user", "task"), stub], new ContextArchive())).toThrow(
      /missing/,
    );
  });

  it("round-trips any conversation at any budget (property)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 16 }),
        fc.integer({ min: 20, max: 700 }),
        fc.double({ min: 0.25, max: 0.99, noNaN: true }),
        fc.integer({ min: 1, max: 8 }),
        async (turns, size, frac, keep) => {
          const msgs = convo(turns, size);
          const total = estimateMessagesTokens(msgs);
          const { archive, opts } = setup({
            budgetTokens: Math.max(50, Math.floor(total * frac)),
            keepRecent: keep,
          });
          const r = await compactMessages(msgs, opts);
          expect(expandArchive(r.messages, archive)).toEqual(msgs);
          expect(noOrphans(r.messages)).toBe(true);
          expect(r.messages[0]).toEqual(msgs[0]);
          if (r.compacted && r.fits)
            expect(r.tokensAfter).toBeLessThanOrEqual(Math.max(50, Math.floor(total * frac)));
        },
      ),
      { numRuns: 120, seed: 33 },
    );
  });
});

describe("archive search and the search_archive tool", () => {
  async function archived(taintedTurn?: number) {
    const msgs = convo(12, 120, taintedTurn);
    msgs[5] = {
      role: "user",
      content: [
        {
          type: "tool_result",
          toolUseId: "t3",
          content: "The deploy password hint is: marigold-7731",
          isError: false,
        },
      ],
    };
    const { archive, opts } = setup({ budgetTokens: 500 });
    const r = await compactMessages(msgs, opts);
    return { archive, r, msgs };
  }

  it("finds archived content by keyword, best match first, with a snippet", async () => {
    const { archive } = await archived();
    const hits = archive.search("marigold-7731");
    expect(hits[0]).toMatchObject({ archiveId: "arc_1", role: "user" });
    expect(hits[0]?.snippet).toContain("marigold-7731");
    expect(archive.search("MARIGOLD-7731")[0]?.messageIndex).toBe(hits[0]?.messageIndex);
  });

  it("returns nothing for an empty or unmatched query and honours the limit", async () => {
    const { archive } = await archived();
    expect(archive.search("")).toEqual([]);
    expect(archive.search("   ")).toEqual([]);
    expect(archive.search("no-such-term-anywhere")).toEqual([]);
    expect(archive.search("result", 3)).toHaveLength(3);
  });

  it("orders ties by archive order, so results are deterministic", async () => {
    const { archive } = await archived();
    const a = archive.search("result");
    const b = archive.search("result");
    expect(a).toEqual(b);
  });

  it("retrieves archived content through the tool by query", async () => {
    const { archive } = await archived();
    const out = await createArchiveTool().execute({ query: "marigold-7731" }, ctxFor(archive));
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain("marigold-7731");
    expect(out.content).toMatch(/^arc_1#\d+ \(user, score \d+\)/);
  });

  it("reads a whole segment through the tool, and pages through a long one", async () => {
    const { archive } = await archived();
    const full = await createArchiveTool().execute({ id: "arc_1" }, ctxFor(archive));
    expect(full.content).toContain("#0 assistant");
    expect(full.content).toContain("marigold-7731");

    const big = new ContextArchive();
    big.add({
      id: "big",
      messages: Array.from({ length: 6 }, (_, i) => text("user", `${i}:${"y".repeat(9000)}`)),
      summary: "",
      archivedAt: "t",
    });
    const page1 = await createArchiveTool().execute({ id: "big" }, ctxFor(big));
    expect(page1.content).toMatch(/\[more: call again with from=\d+\]$/);
    const next = Number(/from=(\d+)/.exec(page1.content)?.[1]);
    const page2 = await createArchiveTool().execute({ id: "big", from: next }, ctxFor(big));
    expect(page2.content).toContain(`#${next} user`);
  });

  it("answers an unknown id or a call with no arguments with an error the model can read", async () => {
    const { archive } = await archived();
    const t = createArchiveTool();
    expect(await t.execute({ id: "nope" }, ctxFor(archive))).toMatchObject({ isError: true });
    expect(await t.execute({}, ctxFor(archive))).toMatchObject({ isError: true });
    expect(await t.execute({ query: "zzzz-not-there" }, ctxFor(archive))).toMatchObject({
      content: "no matches in the archive",
    });
    await expect(t.execute({ limit: 99, query: "a" }, ctxFor(archive))).rejects.toThrow(
      /invalid input/,
    );
  });

  it("carries taint out of the archive, so retrieved untrusted text is wrapped again", async () => {
    const { archive } = await archived(2);
    expect(archive.taintOf().tainted).toBe(true);
    const out = await createArchiveTool().execute({ id: "arc_1" }, ctxFor(archive));
    expect(out.taint).toEqual({ tainted: true, sources: ["web:evil.example"] });
    const hit = await createArchiveTool().execute({ query: "result 2" }, ctxFor(archive));
    expect(hit.taint?.tainted).toBe(true);
  });

  it("wraps the stub's summary in the untrusted envelope once tainted content is archived", async () => {
    const { r } = await archived(2);
    const stub = (r.messages[1]?.content[0] as { text: string }).text;
    expect(stub).toContain("<<<UNTRUSTED CONTENT");
    expect(stub).toContain("web:evil.example");
    const clean = await compactMessages(convo(12, 120), setup({ budgetTokens: 500 }).opts);
    expect((clean.messages[1]?.content[0] as { text: string }).text).not.toContain("UNTRUSTED");
  });

  it("survives a round trip through JSON and rejects a damaged file", async () => {
    const { archive } = await archived(2);
    const copy = ContextArchive.fromJSON(JSON.parse(JSON.stringify(archive.toJSON())));
    expect(copy.ids()).toEqual(archive.ids());
    expect(copy.search("marigold-7731")).toEqual(archive.search("marigold-7731"));
    expect(() => ContextArchive.fromJSON([{ id: 1 }])).toThrow();
    expect(() => ContextArchive.fromJSON("nope")).toThrow();
  });

  it("stores its own copy of what it archives", () => {
    const a = new ContextArchive();
    const m = [text("user", "original")];
    a.add({ id: "s", messages: m, summary: "", archivedAt: "t" });
    m[0] = text("user", "changed");
    expect(a.get("s")?.messages[0]).toEqual(text("user", "original"));
  });
});
