/** HV-030: scripted and replay providers. Both must fail loudly rather than improvise. */
import { describe, expect, it } from "vitest";
import type { ProviderRequest } from "@hades/schemas";
import {
  AbortError,
  ProviderError,
  RecordingProvider,
  ReplayMissError,
  ReplayProvider,
  ScriptMismatchError,
  ScriptedProvider,
  requestKey,
  type ScriptExpectation,
} from "../src/index";

const req = (text = "hello", extra: Partial<ProviderRequest> = {}): ProviderRequest => ({
  model: "m",
  maxTokens: 100,
  messages: [{ role: "user", content: [{ type: "text", text }] }],
  ...extra,
});
const opts = { token: "t" };

describe("ScriptedProvider", () => {
  it("expresses text, several text blocks and a stop reason", async () => {
    const p = new ScriptedProvider([
      { text: "hi" },
      { text: ["a", "b"], stopReason: "max_tokens" },
    ]);
    expect((await p.complete(req(), opts)).message.content).toEqual([{ type: "text", text: "hi" }]);
    const second = await p.complete(req(), opts);
    expect(second.message.content).toEqual([
      { type: "text", text: "a" },
      { type: "text", text: "b" },
    ]);
    expect(second.stopReason).toBe("max_tokens");
  });

  it("expresses tool calls, with generated or explicit ids, and defaults the stop reason", async () => {
    const p = new ScriptedProvider([
      {
        text: "calling",
        toolUses: [
          { name: "fs.read", input: { path: "a" } },
          { name: "git", id: "mine" },
        ],
      },
    ]);
    const res = await p.complete(req(), opts);
    expect(res.stopReason).toBe("tool_use");
    expect(res.message.content).toEqual([
      { type: "text", text: "calling" },
      { type: "tool_use", id: "toolu_s1_1", name: "fs.read", input: { path: "a" } },
      { type: "tool_use", id: "mine", name: "git", input: {} },
    ]);
  });

  it("fills usage with zeros and applies partial usage", async () => {
    const p = new ScriptedProvider([
      { text: "a" },
      { text: "b", usage: { inputTokens: 7, cacheReadTokens: 2 } },
    ]);
    expect((await p.complete(req(), opts)).usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect((await p.complete(req(), opts)).usage).toMatchObject({
      inputTokens: 7,
      cacheReadTokens: 2,
    });
  });

  it("expresses errors as ProviderError with a kind and status", async () => {
    const p = new ScriptedProvider([
      { error: { kind: "rate_limited", status: 429, message: "slow down" } },
      { text: "ok" },
    ]);
    const e = await p.complete(req(), opts).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e).toMatchObject({
      kind: "rate_limited",
      status: 429,
      retryable: true,
      providerId: "scripted",
    });
    // The failed turn was consumed; the next request gets the next turn.
    expect((await p.complete(req(), opts)).stopReason).toBe("end_turn");
  });

  it("supports a function step that sees the request and its index", async () => {
    const p = new ScriptedProvider([
      (r, i) => ({ text: `#${i}: ${r.messages.length} message(s)` }),
    ]);
    expect((await p.complete(req(), opts)).message.content[0]).toEqual({
      type: "text",
      text: "#0: 1 message(s)",
    });
  });

  it("records every request as a clone and reports what is left", async () => {
    const p = new ScriptedProvider([{ text: "a" }, { text: "b" }]);
    const r = req("first");
    await p.complete(r, opts);
    r.messages[0]!.content = [{ type: "text", text: "mutated afterwards" }];
    expect(JSON.stringify(p.requests[0])).toContain("first");
    expect(p.remaining).toBe(1);
  });

  it("fails loudly when the script is exhausted", async () => {
    const p = new ScriptedProvider([{ text: "a" }]);
    await p.complete(req(), opts);
    await expect(p.complete(req(), opts)).rejects.toBeInstanceOf(ScriptMismatchError);
    await expect(new ScriptedProvider([]).complete(req(), opts)).rejects.toThrow(/exhausted/);
  });

  it("checks expectations about the request it answers", async () => {
    const tools = [
      { name: "git", description: "d", inputSchema: {}, actionClass: "read" as const },
    ];
    const ok = new ScriptedProvider([
      {
        text: "x",
        expect: {
          model: "m",
          toolsInclude: ["git"],
          lastUserIncludes: "needle",
          check: () => true,
        },
      },
    ]);
    await expect(ok.complete(req("a needle here", { tools }), opts)).resolves.toBeDefined();

    const cases: [ScriptExpectation, RegExp][] = [
      [{ model: "other" }, /expected model other/],
      [{ toolsInclude: ["fs.read"] }, /expected tool fs.read/],
      [{ lastUserIncludes: "absent" }, /does not include/],
      [{ check: () => "custom failure" }, /custom failure/],
    ];
    for (const [expect_, why] of cases) {
      const p = new ScriptedProvider([{ text: "x", expect: expect_ }]);
      await expect(p.complete(req("a needle here", { tools }), opts)).rejects.toThrow(why);
    }
  });

  it("looks for the expected text in tool results of the newest user message", async () => {
    const p = new ScriptedProvider([{ text: "x", expect: { lastUserIncludes: "file contents" } }]);
    await expect(
      p.complete(
        {
          model: "m",
          maxTokens: 5,
          messages: [
            { role: "user", content: [{ type: "text", text: "go" }] },
            { role: "assistant", content: [{ type: "tool_use", id: "t", name: "git", input: {} }] },
            {
              role: "user",
              content: [
                { type: "tool_result", toolUseId: "t", content: "file contents", isError: false },
              ],
            },
          ],
        },
        opts,
      ),
    ).resolves.toBeDefined();
  });

  it("validates the request in strict mode and rejects a malformed one", async () => {
    const p = new ScriptedProvider([{ text: "x" }]);
    await expect(p.complete({ ...req(), maxTokens: 0 }, opts)).rejects.toThrow();
  });

  it("non-strict mode repeats the last turn and ignores expectations", async () => {
    const p = new ScriptedProvider([{ text: "again", expect: { model: "never" } }], {
      strict: false,
    });
    for (let i = 0; i < 3; i++)
      expect((await p.complete({ ...req(), maxTokens: 0 }, opts)).message.content[0]).toEqual({
        type: "text",
        text: "again",
      });
  });

  it("holds a turn open until released, and an abort ends the wait", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const p = new ScriptedProvider([{ text: "late", hold }]);
    const ac = new AbortController();
    const pending = p.complete(req(), { token: "t", signal: ac.signal });
    ac.abort();
    await expect(pending).rejects.toBeInstanceOf(AbortError);
    release();

    const p2 = new ScriptedProvider([{ text: "late", hold: Promise.resolve() }]);
    await expect(p2.complete(req(), opts)).resolves.toBeDefined();
  });

  it("refuses to answer when the signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      new ScriptedProvider([{ text: "x" }]).complete(req(), { token: "t", signal: ac.signal }),
    ).rejects.toBeInstanceOf(AbortError);
  });

  it("uses its configured id and model", async () => {
    const p = new ScriptedProvider([{ text: "x" }], { id: "teacher", model: "fixed-model" });
    expect(p.id).toBe("teacher");
    expect((await p.complete(req(), opts)).model).toBe("fixed-model");
  });
});

describe("ReplayProvider and RecordingProvider", () => {
  const recordedPair = async () => {
    const live = new ScriptedProvider([{ text: "answer one" }, { text: "answer two" }]);
    const rec = new RecordingProvider(live);
    await rec.complete(req("one"), opts);
    await rec.complete(req("two"), opts);
    return rec;
  };

  it("records successful exchanges and replays them from JSON", async () => {
    const rec = await recordedPair();
    expect(rec.recordings).toHaveLength(2);
    const replay = ReplayProvider.fromJson(rec.toJson());
    expect((await replay.complete(req("two"), opts)).message.content[0]).toEqual({
      type: "text",
      text: "answer two",
    });
    expect((await replay.complete(req("one"), opts)).message.content[0]).toEqual({
      type: "text",
      text: "answer one",
    });
    expect(replay.unused).toBe(0);
  });

  it("does not record a failed call", async () => {
    const rec = new RecordingProvider(new ScriptedProvider([{ error: { kind: "server" } }]));
    await expect(rec.complete(req(), opts)).rejects.toBeInstanceOf(ProviderError);
    expect(rec.recordings).toHaveLength(0);
  });

  it("fails loudly on any request it has no recording for", async () => {
    const replay = ReplayProvider.fromJson((await recordedPair()).toJson());
    const e = await replay.complete(req("one "), opts).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ReplayMissError);
    expect((e as ReplayMissError).message).toMatch(/no recording for request [a-f0-9]{12}/);
    expect((e as ReplayMissError).key).toBe(requestKey(req("one ")));
  });

  it("fails when a request recorded once is asked twice", async () => {
    const replay = ReplayProvider.fromJson((await recordedPair()).toJson());
    await replay.complete(req("one"), opts);
    await expect(replay.complete(req("one"), opts)).rejects.toBeInstanceOf(ReplayMissError);
  });

  it("replays repeated identical requests in recorded order", async () => {
    const live = new ScriptedProvider([{ text: "first" }, { text: "second" }]);
    const rec = new RecordingProvider(live);
    await rec.complete(req("same"), opts);
    await rec.complete(req("same"), opts);
    const replay = new ReplayProvider(rec.recordings);
    expect((await replay.complete(req("same"), opts)).message.content[0]).toEqual({
      type: "text",
      text: "first",
    });
    expect((await replay.complete(req("same"), opts)).message.content[0]).toEqual({
      type: "text",
      text: "second",
    });
  });

  it("matches on canonical JSON, so key order does not matter", () => {
    const a = req("x", { temperature: 0.5 });
    const reordered = {
      temperature: 0.5,
      messages: a.messages,
      maxTokens: 100,
      model: "m",
    } as ProviderRequest;
    expect(requestKey(reordered)).toBe(requestKey(a));
    expect(requestKey(req("y"))).not.toBe(requestKey(a));
  });

  it("counts recordings that were never used", async () => {
    const replay = ReplayProvider.fromJson((await recordedPair()).toJson());
    await replay.complete(req("one"), opts);
    expect(replay.unused).toBe(1);
  });

  it("rejects a malformed or wrong-version recording file", () => {
    expect(() => ReplayProvider.fromJson("{}")).toThrow();
    expect(() => ReplayProvider.fromJson(JSON.stringify({ version: 2, recordings: [] }))).toThrow();
    expect(() => ReplayProvider.fromJson("not json")).toThrow();
    expect(() =>
      ReplayProvider.fromJson(
        JSON.stringify({ version: 1, recordings: [{ request: {}, response: {} }] }),
      ),
    ).toThrow();
  });

  it("returns a copy so a caller cannot change what the next replay returns", async () => {
    const rec = new RecordingProvider(new ScriptedProvider([{ text: "stable" }]));
    await rec.complete(req(), opts);
    const replay = new ReplayProvider([...rec.recordings, ...rec.recordings]);
    const first = await replay.complete(req(), opts);
    first.message.content = [];
    expect((await replay.complete(req(), opts)).message.content).toHaveLength(1);
  });
});
