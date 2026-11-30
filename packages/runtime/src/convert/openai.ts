/**
 * IR <-> OpenAI chat-completions wire format (POST /v1/chat/completions), which most
 * self-hosted servers (vLLM, llama.cpp, Ollama, LM Studio) also speak.
 *
 * Mapping notes (see README "Decisions"):
 * - Tool results become `role: "tool"` messages placed before any user text in the same turn.
 * - `isError` has no wire equivalent and is not carried; the runner already words error results.
 * - An assistant turn is rendered as texts then tool calls; that is the canonical IR order.
 * - `prompt_tokens` includes cached tokens; the IR counts them separately like Anthropic does.
 */
import { z } from "zod";
import type {
  ContentBlock,
  Message,
  ProviderRequest,
  ProviderResponse,
  StopReason,
  Usage,
} from "@hades/schemas";
import { ToolNameCodec } from "./toolnames";

type TextPart = { type: "text"; text: string };
export type OpenAIMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | TextPart[] }
  | {
      role: "assistant";
      content: string | TextPart[] | null;
      tool_calls?: {
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

export interface OpenAIRequestBody {
  model: string;
  messages: OpenAIMessage[];
  max_tokens: number;
  tools?: {
    type: "function";
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }[];
  temperature?: number;
  stop?: string[];
}

/** Key used when the model emits tool arguments that are not a JSON object. */
export const INVALID_ARGS_KEY = "__invalid_json_arguments";

const texts = (blocks: ContentBlock[]): TextPart[] =>
  blocks
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => ({ type: "text", text: b.text }));

const packText = (parts: TextPart[]): string | TextPart[] =>
  parts.length === 1 ? parts[0]!.text : parts;

export function messagesToOpenAI(
  msgs: readonly Message[],
  codec = new ToolNameCodec(),
): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  for (const m of msgs) {
    if (m.role === "user") {
      for (const b of m.content)
        if (b.type === "tool_result")
          out.push({ role: "tool", tool_call_id: b.toolUseId, content: b.content });
      const t = texts(m.content);
      if (t.length) out.push({ role: "user", content: packText(t) });
    } else {
      const t = texts(m.content);
      const calls = m.content
        .filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use")
        .map((b) => ({
          id: b.id,
          type: "function" as const,
          function: { name: codec.encode(b.name), arguments: JSON.stringify(b.input) },
        }));
      out.push({
        role: "assistant",
        content: t.length ? packText(t) : null,
        ...(calls.length ? { tool_calls: calls } : {}),
      });
    }
  }
  return out;
}

const WirePart = z.object({ type: z.string(), text: z.string().optional() }).loose();
const WireContent = z.union([z.string(), z.array(WirePart)]).nullish();
const WireToolCall = z
  .object({
    id: z.string(),
    type: z.literal("function").optional(),
    function: z.object({ name: z.string(), arguments: z.string() }).loose(),
  })
  .loose();
const WireMessage = z.discriminatedUnion("role", [
  z.object({ role: z.literal("system"), content: WireContent }).loose(),
  z.object({ role: z.literal("developer"), content: WireContent }).loose(),
  z.object({ role: z.literal("user"), content: WireContent }).loose(),
  z
    .object({
      role: z.literal("assistant"),
      content: WireContent,
      tool_calls: z.array(WireToolCall).nullish(),
    })
    .loose(),
  z.object({ role: z.literal("tool"), tool_call_id: z.string(), content: WireContent }).loose(),
]);

const contentTexts = (c: z.infer<typeof WireContent>): ContentBlock[] => {
  if (c === null || c === undefined) return [];
  if (typeof c === "string") return c.length ? [{ type: "text", text: c }] : [];
  return c
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => ({ type: "text", text: p.text! }));
};

const joinText = (c: z.infer<typeof WireContent>): string =>
  contentTexts(c)
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("");

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  // Keep the raw text so the tool's input validation rejects it and the model sees why.
  return { [INVALID_ARGS_KEY]: raw };
}

export function messagesFromOpenAI(
  raw: readonly unknown[],
  codec = new ToolNameCodec(),
): { system?: string; messages: Message[] } {
  const messages: Message[] = [];
  let system: string | undefined;
  // True while the last IR user message was opened by tool results in this turn.
  let openToolTurn = false;
  for (const r of raw) {
    const m = WireMessage.parse(r);
    if (m.role === "system" || m.role === "developer") {
      system = system === undefined ? joinText(m.content) : `${system}\n\n${joinText(m.content)}`;
      continue;
    }
    if (m.role === "tool") {
      const block: ContentBlock = {
        type: "tool_result",
        toolUseId: m.tool_call_id,
        content: joinText(m.content),
        isError: false,
      };
      const last = messages.at(-1);
      if (openToolTurn && last) last.content.push(block);
      else messages.push({ role: "user", content: [block] });
      openToolTurn = true;
      continue;
    }
    if (m.role === "user") {
      const blocks = contentTexts(m.content);
      const last = messages.at(-1);
      if (openToolTurn && last) last.content.push(...blocks);
      else messages.push({ role: "user", content: blocks });
      openToolTurn = false;
      continue;
    }
    openToolTurn = false;
    const blocks: ContentBlock[] = contentTexts(m.content);
    for (const tc of m.tool_calls ?? [])
      blocks.push({
        type: "tool_use",
        id: tc.id,
        name: codec.decode(tc.function.name),
        input: parseArgs(tc.function.arguments),
      });
    messages.push({ role: "assistant", content: blocks });
  }
  return system === undefined ? { messages } : { system, messages };
}

export function requestToOpenAI(req: ProviderRequest): OpenAIRequestBody {
  const codec = ToolNameCodec.forTools(req.tools);
  const messages: OpenAIMessage[] = [];
  if (req.system !== undefined) messages.push({ role: "system", content: req.system });
  messages.push(...messagesToOpenAI(req.messages, codec));
  const body: OpenAIRequestBody = { model: req.model, messages, max_tokens: req.maxTokens };
  if (req.tools?.length)
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: {
        name: codec.encode(t.name),
        description: t.description,
        parameters: t.inputSchema,
      },
    }));
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.stopSequences?.length) body.stop = req.stopSequences;
  return body;
}

const FINISH: Record<string, StopReason> = {
  stop: "end_turn",
  tool_calls: "tool_use",
  function_call: "tool_use",
  length: "max_tokens",
  content_filter: "refusal",
};

export function stopReasonFromOpenAI(
  f: string | null | undefined,
  hasToolCalls: boolean,
): StopReason {
  // Some servers report "stop" even when they returned tool calls.
  if (hasToolCalls) return "tool_use";
  const r = f ? FINISH[f] : undefined;
  if (!r) throw new Error(`unknown OpenAI finish_reason: ${String(f)}`);
  return r;
}

export const OpenAIUsageSchema = z
  .object({
    prompt_tokens: z.int().nonnegative(),
    completion_tokens: z.int().nonnegative(),
    prompt_tokens_details: z
      .object({ cached_tokens: z.int().nonnegative().nullish() })
      .loose()
      .nullish(),
  })
  .loose();

export function usageFromOpenAI(u: z.infer<typeof OpenAIUsageSchema> | null | undefined): Usage {
  if (!u) return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const cached = Math.min(u.prompt_tokens, u.prompt_tokens_details?.cached_tokens ?? 0);
  return {
    inputTokens: u.prompt_tokens - cached,
    outputTokens: u.completion_tokens,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
  };
}

export function usageToOpenAI(u: Usage) {
  return {
    prompt_tokens: u.inputTokens + u.cacheReadTokens,
    completion_tokens: u.outputTokens,
    total_tokens: u.inputTokens + u.cacheReadTokens + u.outputTokens,
    prompt_tokens_details: { cached_tokens: u.cacheReadTokens },
  };
}

export const OpenAIResponseSchema = z
  .object({
    model: z.string(),
    choices: z
      .array(
        z
          .object({
            message: z
              .object({
                role: z.literal("assistant"),
                content: WireContent,
                tool_calls: z.array(WireToolCall).nullish(),
              })
              .loose(),
            finish_reason: z.string().nullish(),
          })
          .loose(),
      )
      .min(1),
    usage: OpenAIUsageSchema.nullish(),
  })
  .loose();

export function responseFromOpenAI(raw: unknown, codec = new ToolNameCodec()): ProviderResponse {
  const r = OpenAIResponseSchema.parse(raw);
  const choice = r.choices[0]!;
  const [message] = messagesFromOpenAI([choice.message], codec).messages;
  const msg: Message = message ?? { role: "assistant", content: [] };
  return {
    model: r.model,
    message: msg,
    stopReason: stopReasonFromOpenAI(
      choice.finish_reason,
      (choice.message.tool_calls ?? []).length > 0,
    ),
    usage: usageFromOpenAI(r.usage),
  };
}

const FINISH_TO_WIRE: Record<StopReason, string> = {
  end_turn: "stop",
  stop_sequence: "stop",
  tool_use: "tool_calls",
  max_tokens: "length",
  refusal: "content_filter",
};

/** The inverse, used by the fake server in tests and by recorded fixtures. */
export function responseToOpenAI(
  res: ProviderResponse,
  codec = new ToolNameCodec(),
  id = "chatcmpl-fixture",
) {
  const [message] = messagesToOpenAI([res.message], codec);
  return {
    id,
    object: "chat.completion",
    created: 0,
    model: res.model,
    choices: [{ index: 0, message, finish_reason: FINISH_TO_WIRE[res.stopReason] }],
    usage: usageToOpenAI(res.usage),
  };
}
