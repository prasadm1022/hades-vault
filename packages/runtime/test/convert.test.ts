/**
 * HV-027: message IR <-> Anthropic and OpenAI wire formats. Fixtures are in test/fixtures; see the
 * `_provenance` field there (hand-written to the public API references, not live recordings).
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Message, ProviderRequest, ProviderResponse, StopReason, Usage } from "@hades/schemas";
import {
  INVALID_ARGS_KEY,
  ToolNameCodec,
  messagesFromAnthropic,
  messagesFromOpenAI,
  messagesToAnthropic,
  messagesToOpenAI,
  requestToAnthropic,
  requestToOpenAI,
  responseFromAnthropic,
  responseFromOpenAI,
  responseToAnthropic,
  responseToOpenAI,
  stopReasonFromAnthropic,
  stopReasonFromOpenAI,
  usageFromOpenAI,
} from "../src/index";
import anthropic from "./fixtures/anthropic.json";
import openai from "./fixtures/openai.json";

const TOOLS = [
  {
    name: "fs.read",
    description: "Read a file.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
    actionClass: "read" as const,
  },
  {
    name: "git",
    description: "Run git.",
    inputSchema: { type: "object", properties: {} },
    actionClass: "write-external" as const,
  },
];

const MESSAGES: Message[] = [
  { role: "user", content: [{ type: "text", text: "Read README.md and summarise it." }] },
  {
    role: "assistant",
    content: [
      { type: "text", text: "Reading it." },
      { type: "tool_use", id: "toolu_01", name: "fs.read", input: { path: "README.md" } },
    ],
  },
  {
    role: "user",
    content: [{ type: "tool_result", toolUseId: "toolu_01", content: "# Title", isError: false }],
  },
];

const REQUEST: ProviderRequest = {
  model: "claude-example-model",
  system: "You are a careful assistant.",
  maxTokens: 1024,
  temperature: 0.2,
  stopSequences: ["END"],
  tools: TOOLS,
  messages: MESSAGES,
};

const usage = (u: Partial<Usage> = {}): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  ...u,
});

describe("tool name codec", () => {
  it("encodes dots as double underscores and decodes through the request's own table", () => {
    const codec = ToolNameCodec.forTools(TOOLS);
    expect(codec.encode("fs.read")).toBe("fs__read");
    expect(codec.decode("fs__read")).toBe("fs.read");
    expect(codec.decode("git")).toBe("git");
  });

  it("never mis-decodes a real name that already contains double underscores", () => {
    const codec = new ToolNameCodec(["a__b", "c.d"]);
    expect(codec.decode("a__b")).toBe("a__b");
    expect(codec.decode("c__d")).toBe("c.d");
  });

  it("fails loudly when two names would collide on the wire", () => {
    expect(() => new ToolNameCodec(["a.b", "a__b"])).toThrow(/collision/);
  });

  it("returns a name the model invented as it came, so the runner can reject it", () => {
    expect(new ToolNameCodec(["fs.read"]).decode("rm__rf")).toBe("rm__rf");
  });
});

describe("Anthropic wire format", () => {
  it("renders the golden request exactly", () => {
    expect(requestToAnthropic(REQUEST)).toEqual(anthropic.requestGolden);
  });

  it("omits optional request fields that were not set", () => {
    const body = requestToAnthropic({
      model: "m",
      maxTokens: 10,
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });
    expect(Object.keys(body).sort()).toEqual(["max_tokens", "messages", "model"]);
  });

  it("parses a text response", () => {
    expect(responseFromAnthropic(anthropic.text)).toEqual({
      model: "claude-example-model",
      message: { role: "assistant", content: [{ type: "text", text: "Hello! How can I help?" }] },
      stopReason: "end_turn",
      usage: usage({ inputTokens: 12, outputTokens: 9 }),
    });
  });

  it("parses tool use, decodes the tool name and maps all four usage counters", () => {
    const res = responseFromAnthropic(anthropic.toolUse, ToolNameCodec.forTools(TOOLS));
    expect(res.stopReason).toBe("tool_use");
    expect(res.message.content).toEqual([
      { type: "text", text: "I'll read the file." },
      {
        type: "tool_use",
        id: "toolu_01A09q90qw90lq917835lq9",
        name: "fs.read",
        input: { path: "README.md" },
      },
    ]);
    expect(res.usage).toEqual(
      usage({ inputTokens: 2095, outputTokens: 84, cacheReadTokens: 400, cacheWriteTokens: 1500 }),
    );
  });

  it("keeps parallel tool calls in order", () => {
    const res = responseFromAnthropic(anthropic.parallelTools, ToolNameCodec.forTools(TOOLS));
    expect(res.message.content.map((b) => (b.type === "tool_use" ? b.id : b.type))).toEqual([
      "toolu_a",
      "toolu_b",
    ]);
  });

  it("drops thinking blocks, which the API accepts missing from history", () => {
    const res = responseFromAnthropic(anthropic.thinking);
    expect(res.message.content).toEqual([{ type: "text", text: "Answer." }]);
  });

  it.each([
    ["maxTokens", "max_tokens"],
    ["stopSequence", "stop_sequence"],
    ["refusal", "refusal"],
    ["text", "end_turn"],
    ["toolUse", "tool_use"],
  ] as const)("maps the %s fixture to stop reason %s", (name, expected) => {
    expect(responseFromAnthropic(anthropic[name]).stopReason).toBe(expected);
  });

  it("maps documented wire stop reasons and rejects unknown ones (fail closed)", () => {
    expect(stopReasonFromAnthropic("pause_turn")).toBe("end_turn");
    expect(stopReasonFromAnthropic("model_context_window_exceeded")).toBe("max_tokens");
    expect(() => stopReasonFromAnthropic("something_new")).toThrow(/unknown Anthropic stop_reason/);
    expect(() => stopReasonFromAnthropic(null)).toThrow();
    expect(() => responseFromAnthropic(anthropic.unknownStop)).toThrow();
  });

  it("rejects a malformed response instead of guessing", () => {
    expect(() => responseFromAnthropic({ role: "assistant" })).toThrow();
    expect(() =>
      responseFromAnthropic({ ...anthropic.text, usage: { input_tokens: -1, output_tokens: 1 } }),
    ).toThrow();
    expect(() => responseFromAnthropic(null)).toThrow();
  });

  it("reads missing cache counters as zero", () => {
    const res = responseFromAnthropic({
      ...anthropic.text,
      usage: { input_tokens: 3, output_tokens: 4 },
    });
    expect(res.usage).toEqual(usage({ inputTokens: 3, outputTokens: 4 }));
  });

  it("round-trips messages without loss", () => {
    const codec = ToolNameCodec.forTools(TOOLS);
    expect(messagesFromAnthropic(messagesToAnthropic(MESSAGES, codec), codec)).toEqual(MESSAGES);
  });

  it("round-trips a full response without loss", () => {
    const codec = ToolNameCodec.forTools(TOOLS);
    const res: ProviderResponse = {
      model: "m",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "a" },
          {
            type: "tool_use",
            id: "t1",
            name: "fs.read",
            input: { path: "x", n: 1, deep: { k: [1, 2] } },
          },
          { type: "tool_use", id: "t2", name: "git", input: {} },
        ],
      },
      stopReason: "tool_use",
      usage: usage({ inputTokens: 5, outputTokens: 6, cacheReadTokens: 7, cacheWriteTokens: 8 }),
    };
    expect(responseFromAnthropic(responseToAnthropic(res, codec), codec)).toEqual(res);
  });

  it("does not put runtime taint on the wire", () => {
    const msgs: Message[] = [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t", name: "git", input: {} }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolUseId: "t",
            content: "x",
            isError: true,
            taint: { tainted: true, sources: ["web:evil.example"] },
          },
        ],
      },
    ];
    const wire = JSON.stringify(messagesToAnthropic(msgs));
    expect(wire).not.toContain("evil.example");
    expect(wire).not.toContain("taint");
    expect(wire).toContain('"is_error":true');
  });

  it("accepts string content and array tool results from the wire", () => {
    const out = messagesFromAnthropic([
      { role: "user", content: "plain" },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t",
            content: [
              { type: "text", text: "a" },
              { type: "text", text: "b" },
            ],
            is_error: true,
          },
        ],
      },
    ]);
    expect(out[0]?.content).toEqual([{ type: "text", text: "plain" }]);
    expect(out[1]?.content).toEqual([
      { type: "tool_result", toolUseId: "t", content: "ab", isError: true },
    ]);
  });
});

describe("OpenAI-compatible wire format", () => {
  it("renders the golden request exactly", () => {
    expect(requestToOpenAI({ ...REQUEST, model: "local-model" })).toEqual(openai.requestGolden);
  });

  it("puts tool results before user text in the same turn", () => {
    const out = messagesToOpenAI(
      [
        {
          role: "user",
          content: [
            { type: "tool_result", toolUseId: "a", content: "r1", isError: false },
            { type: "tool_result", toolUseId: "b", content: "r2", isError: false },
            { type: "text", text: "and now?" },
          ],
        },
      ],
      new ToolNameCodec(),
    );
    expect(out).toEqual([
      { role: "tool", tool_call_id: "a", content: "r1" },
      { role: "tool", tool_call_id: "b", content: "r2" },
      { role: "user", content: "and now?" },
    ]);
  });

  it("parses a text response", () => {
    expect(responseFromOpenAI(openai.text)).toEqual({
      model: "local-model",
      message: { role: "assistant", content: [{ type: "text", text: "Hello! How can I help?" }] },
      stopReason: "end_turn",
      usage: usage({ inputTokens: 12, outputTokens: 9 }),
    });
  });

  it("parses parallel tool calls, decoding names and parsing argument JSON", () => {
    const res = responseFromOpenAI(openai.toolCalls, ToolNameCodec.forTools(TOOLS));
    expect(res.stopReason).toBe("tool_use");
    expect(res.message.content).toEqual([
      { type: "tool_use", id: "call_a", name: "fs.read", input: { path: "a.txt" } },
      { type: "tool_use", id: "call_b", name: "git", input: { subcommand: "status" } },
    ]);
  });

  it("separates cached tokens from fresh input like the Anthropic mapping does", () => {
    const res = responseFromOpenAI(openai.toolCalls);
    expect(res.usage).toEqual(usage({ inputTokens: 1695, outputTokens: 84, cacheReadTokens: 400 }));
  });

  it("reports tool_use when a server says `stop` but returned tool calls", () => {
    const res = responseFromOpenAI(openai.stopWithToolCalls, ToolNameCodec.forTools(TOOLS));
    expect(res.stopReason).toBe("tool_use");
    expect(res.message.content).toEqual([
      { type: "tool_use", id: "call_c", name: "git", input: {} },
    ]);
  });

  it("keeps unparseable tool arguments under a marker key so validation rejects them", () => {
    const res = responseFromOpenAI(openai.badArguments);
    const use = res.message.content[0];
    expect(use).toMatchObject({ type: "tool_use", id: "call_d" });
    expect(use && use.type === "tool_use" && Object.keys(use.input)).toEqual([INVALID_ARGS_KEY]);
  });

  it("treats arguments that parse to a non-object as invalid", () => {
    const body = structuredClone(openai.toolCalls);
    body.choices[0]!.message.tool_calls![0]!.function.arguments = "[1,2]";
    const res = responseFromOpenAI(body);
    const use = res.message.content[0];
    expect(use && use.type === "tool_use" && INVALID_ARGS_KEY in use.input).toBe(true);
  });

  it.each([
    ["length", "max_tokens"],
    ["contentFilter", "refusal"],
    ["text", "end_turn"],
  ] as const)("maps the %s fixture to stop reason %s", (name, expected) => {
    expect(responseFromOpenAI(openai[name]).stopReason).toBe(expected);
  });

  it("treats a missing usage block as zero and rejects an unknown finish reason", () => {
    expect(responseFromOpenAI(openai.noUsage).usage).toEqual(usage());
    expect(() => responseFromOpenAI(openai.unknownFinish)).toThrow(/unknown OpenAI finish_reason/);
    expect(() => stopReasonFromOpenAI(undefined, false)).toThrow();
  });

  it("rejects a malformed response", () => {
    expect(() => responseFromOpenAI({ model: "m", choices: [] })).toThrow();
    expect(() => responseFromOpenAI({ choices: [{}] })).toThrow();
  });

  it("clamps cached tokens to the prompt size", () => {
    const u = usageFromOpenAI({
      prompt_tokens: 10,
      completion_tokens: 1,
      prompt_tokens_details: { cached_tokens: 99 },
    });
    expect(u).toEqual(usage({ inputTokens: 0, outputTokens: 1, cacheReadTokens: 10 }));
  });

  it("round-trips messages in canonical order without loss", () => {
    const codec = ToolNameCodec.forTools(TOOLS);
    const wire = messagesToOpenAI(MESSAGES, codec);
    expect(messagesFromOpenAI(wire, codec).messages).toEqual(MESSAGES);
  });

  it("carries the system prompt out and back", () => {
    const body = requestToOpenAI(REQUEST);
    const back = messagesFromOpenAI(body.messages, ToolNameCodec.forTools(TOOLS));
    expect(back.system).toBe("You are a careful assistant.");
    expect(back.messages).toEqual(MESSAGES);
  });

  it("round-trips a full response without loss (cache writes are not billed separately)", () => {
    const codec = ToolNameCodec.forTools(TOOLS);
    const res: ProviderResponse = {
      model: "m",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "a" },
          { type: "tool_use", id: "t1", name: "fs.read", input: { path: "x" } },
        ],
      },
      stopReason: "tool_use",
      usage: usage({ inputTokens: 5, outputTokens: 6, cacheReadTokens: 7 }),
    };
    expect(responseFromOpenAI(responseToOpenAI(res, codec), codec)).toEqual(res);
  });

  it("does not put runtime taint on the wire", () => {
    const wire = JSON.stringify(
      messagesToOpenAI([
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              toolUseId: "t",
              content: "x",
              isError: false,
              taint: { tainted: true, sources: ["web:evil.example"] },
            },
          ],
        },
      ]),
    );
    expect(wire).not.toContain("evil.example");
  });

  it("merges developer and system messages into one system prompt", () => {
    const out = messagesFromOpenAI([
      { role: "system", content: "one" },
      { role: "developer", content: [{ type: "text", text: "two" }] },
      { role: "user", content: "hi" },
    ]);
    expect(out.system).toBe("one\n\ntwo");
    expect(out.messages).toEqual([{ role: "user", content: [{ type: "text", text: "hi" }] }]);
  });
});

describe("stop reasons and usage map consistently across providers", () => {
  const STOPS: StopReason[] = ["end_turn", "tool_use", "max_tokens", "stop_sequence", "refusal"];
  const res = (stopReason: StopReason): ProviderResponse => ({
    model: "m",
    message: {
      role: "assistant",
      content:
        stopReason === "tool_use"
          ? [{ type: "tool_use", id: "t", name: "git", input: {} }]
          : [{ type: "text", text: "x" }],
    },
    stopReason,
    usage: usage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 10 }),
  });

  it.each(STOPS)("Anthropic keeps %s", (s) => {
    const codec = ToolNameCodec.forTools(TOOLS);
    expect(responseFromAnthropic(responseToAnthropic(res(s), codec), codec).stopReason).toBe(s);
  });

  it.each(STOPS)(
    "OpenAI maps %s (stop_sequence has no finish reason and reads back as end_turn)",
    (s) => {
      const codec = ToolNameCodec.forTools(TOOLS);
      const back = responseFromOpenAI(responseToOpenAI(res(s), codec), codec).stopReason;
      expect(back).toBe(s === "stop_sequence" ? "end_turn" : s);
    },
  );

  it("conserves fresh plus cached input tokens through either wire", () => {
    const codec = ToolNameCodec.forTools(TOOLS);
    const r = res("end_turn");
    const a = responseFromAnthropic(responseToAnthropic(r, codec), codec).usage;
    const o = responseFromOpenAI(responseToOpenAI(r, codec), codec).usage;
    expect(a).toEqual(r.usage);
    expect(o.inputTokens + o.cacheReadTokens).toBe(r.usage.inputTokens + r.usage.cacheReadTokens);
    expect(o.cacheWriteTokens).toBe(0);
    expect(o.outputTokens).toBe(r.usage.outputTokens);
  });
});

// --- property: lossless round trips ---------------------------------------------------------

const NAMES = ["fs.read", "fs.write", "git", "net.fetch", "mcp.fixture.echo"] as const;
const text = fc.string({ minLength: 1, maxLength: 30 });
const input = fc.record({
  path: text,
  n: fc.integer({ min: -1000, max: 1000 }),
  flag: fc.boolean(),
  list: fc.array(text, { maxLength: 3 }),
  nested: fc.record({ none: fc.constant(null), s: text }),
});
const ids = fc.stringMatching(/^[a-z0-9]{4,12}$/);

/** A canonical conversation: user, assistant, user, ... with every tool_use answered. */
const conversation = fc
  .array(
    fc.record({
      userText: text,
      assistantText: fc.option(text, { nil: undefined }),
      uses: fc.array(fc.record({ name: fc.constantFrom(...NAMES), input }), { maxLength: 3 }),
      results: fc.array(text, { minLength: 3, maxLength: 3 }),
      extraText: fc.option(text, { nil: undefined }),
    }),
    { minLength: 1, maxLength: 4 },
  )
  .chain((turns) =>
    fc.array(ids, { minLength: 12, maxLength: 12 }).map((pool): Message[] => {
      const msgs: Message[] = [];
      let k = 0;
      turns.forEach((t, i) => {
        // The first user message is plain text; later ones answer the previous assistant turn.
        const prev = msgs[msgs.length - 1];
        const answers =
          prev?.content.flatMap((b, j) =>
            b.type === "tool_use"
              ? [
                  {
                    type: "tool_result" as const,
                    toolUseId: b.id,
                    content: t.results[j] ?? "r",
                    isError: false,
                  },
                ]
              : [],
          ) ?? [];
        msgs.push({
          role: "user",
          content: [
            ...answers,
            ...(i === 0 || t.extraText !== undefined || !answers.length
              ? [{ type: "text" as const, text: t.extraText ?? t.userText }]
              : []),
          ],
        });
        const uses = t.uses.map((u) => ({
          type: "tool_use" as const,
          id: `${pool[k++ % pool.length]}_${i}_${k}`,
          name: u.name,
          input: u.input,
        }));
        const content: Message["content"] = [
          ...(t.assistantText !== undefined
            ? [{ type: "text" as const, text: t.assistantText }]
            : []),
          ...uses,
        ];
        msgs.push({
          role: "assistant",
          content: content.length ? content : [{ type: "text", text: "ok" }],
        });
      });
      return msgs;
    }),
  );

describe("round-trip properties", () => {
  const codec = new ToolNameCodec(NAMES);

  it("Anthropic: messages survive the wire unchanged", () => {
    fc.assert(
      fc.property(conversation, (msgs) => {
        expect(
          messagesFromAnthropic(
            JSON.parse(JSON.stringify(messagesToAnthropic(msgs, codec))),
            codec,
          ),
        ).toEqual(msgs);
      }),
      { numRuns: 200, seed: 27 },
    );
  });

  it("OpenAI: canonical messages survive the wire unchanged", () => {
    fc.assert(
      fc.property(conversation, (msgs) => {
        const wire = JSON.parse(JSON.stringify(messagesToOpenAI(msgs, codec)));
        expect(messagesFromOpenAI(wire, codec).messages).toEqual(msgs);
      }),
      { numRuns: 200, seed: 29 },
    );
  });
});
