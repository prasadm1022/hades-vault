/**
 * IR <-> Anthropic Messages API wire format. Shapes follow the public API reference
 * (POST /v1/messages). Wire input coming back from the network is validated with zod.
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

export type AnthropicContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

export interface AnthropicMessage {
  role: "user" | "assistant";
  content: AnthropicContentBlock[];
}

export interface AnthropicRequestBody {
  model: string;
  max_tokens: number;
  system?: string;
  messages: AnthropicMessage[];
  tools?: { name: string; description: string; input_schema: Record<string, unknown> }[];
  temperature?: number;
  stop_sequences?: string[];
}

const WireText = z.object({ type: z.literal("text"), text: z.string() }).loose();
const WireToolUse = z
  .object({
    type: z.literal("tool_use"),
    id: z.string(),
    name: z.string(),
    input: z.record(z.string(), z.unknown()),
  })
  .loose();
const WireToolResult = z
  .object({
    type: z.literal("tool_result"),
    tool_use_id: z.string(),
    content: z.union([z.string(), z.array(WireText)]).optional(),
    is_error: z.boolean().optional(),
  })
  .loose();
/** Unknown block kinds (thinking, server tools) are kept as passthrough and dropped from the IR. */
const WireOther = z.object({ type: z.string() }).loose();
const WireBlock = z.union([WireText, WireToolUse, WireToolResult, WireOther]);

export const AnthropicUsageSchema = z
  .object({
    input_tokens: z.int().nonnegative(),
    output_tokens: z.int().nonnegative(),
    cache_read_input_tokens: z.int().nonnegative().nullish(),
    cache_creation_input_tokens: z.int().nonnegative().nullish(),
  })
  .loose();

export const AnthropicResponseSchema = z
  .object({
    type: z.literal("message").optional(),
    role: z.literal("assistant"),
    model: z.string(),
    content: z.array(WireBlock),
    stop_reason: z.string().nullable(),
    usage: AnthropicUsageSchema,
  })
  .loose();
export type AnthropicResponseBody = z.infer<typeof AnthropicResponseSchema>;

const STOP_FROM_WIRE: Record<string, StopReason> = {
  end_turn: "end_turn",
  tool_use: "tool_use",
  max_tokens: "max_tokens",
  stop_sequence: "stop_sequence",
  refusal: "refusal",
  // Server-tool pauses do not occur without server tools; treat as a finished turn.
  pause_turn: "end_turn",
  model_context_window_exceeded: "max_tokens",
};

export function stopReasonFromAnthropic(s: string | null): StopReason {
  const r = s === null ? undefined : STOP_FROM_WIRE[s];
  if (!r) throw new Error(`unknown Anthropic stop_reason: ${String(s)}`);
  return r;
}

export function usageFromAnthropic(u: z.infer<typeof AnthropicUsageSchema>): Usage {
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
  };
}

export function usageToAnthropic(u: Usage) {
  return {
    input_tokens: u.inputTokens,
    output_tokens: u.outputTokens,
    cache_read_input_tokens: u.cacheReadTokens,
    cache_creation_input_tokens: u.cacheWriteTokens,
  };
}

function blockToWire(b: ContentBlock, codec: ToolNameCodec): AnthropicContentBlock {
  switch (b.type) {
    case "text":
      return { type: "text", text: b.text };
    case "tool_use":
      return { type: "tool_use", id: b.id, name: codec.encode(b.name), input: b.input };
    case "tool_result":
      // Taint is runtime metadata; the model sees it through the untrusted-content envelope.
      return {
        type: "tool_result",
        tool_use_id: b.toolUseId,
        content: b.content,
        ...(b.isError ? { is_error: true } : {}),
      };
  }
}

export function messagesToAnthropic(
  msgs: readonly Message[],
  codec = new ToolNameCodec(),
): AnthropicMessage[] {
  return msgs.map((m) => ({ role: m.role, content: m.content.map((b) => blockToWire(b, codec)) }));
}

function blockFromWire(raw: unknown, codec: ToolNameCodec): ContentBlock | undefined {
  const b = WireBlock.parse(raw) as { type: string } & Record<string, unknown>;
  if (b.type === "text") return { type: "text", text: WireText.parse(b).text };
  if (b.type === "tool_use") {
    const t = WireToolUse.parse(b);
    return { type: "tool_use", id: t.id, name: codec.decode(t.name), input: t.input };
  }
  if (b.type === "tool_result") {
    const t = WireToolResult.parse(b);
    const content =
      typeof t.content === "string" ? t.content : (t.content ?? []).map((x) => x.text).join("");
    return { type: "tool_result", toolUseId: t.tool_use_id, content, isError: t.is_error ?? false };
  }
  return undefined;
}

export function messagesFromAnthropic(
  msgs: readonly unknown[],
  codec = new ToolNameCodec(),
): Message[] {
  return msgs.map((raw) => {
    const m = z
      .object({
        role: z.enum(["user", "assistant"]),
        content: z.union([z.string(), z.array(z.unknown())]),
      })
      .parse(raw);
    const content =
      typeof m.content === "string"
        ? [{ type: "text" as const, text: m.content }]
        : m.content
            .map((b) => blockFromWire(b, codec))
            .filter((b): b is ContentBlock => b !== undefined);
    return { role: m.role, content };
  });
}

export function requestToAnthropic(req: ProviderRequest): AnthropicRequestBody {
  const codec = ToolNameCodec.forTools(req.tools);
  const body: AnthropicRequestBody = {
    model: req.model,
    max_tokens: req.maxTokens,
    messages: messagesToAnthropic(req.messages, codec),
  };
  if (req.system !== undefined) body.system = req.system;
  if (req.tools?.length)
    body.tools = req.tools.map((t) => ({
      name: codec.encode(t.name),
      description: t.description,
      input_schema: t.inputSchema,
    }));
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.stopSequences?.length) body.stop_sequences = req.stopSequences;
  return body;
}

/**
 * Parse a response body. Thinking and other non-IR blocks are dropped; the API accepts history
 * without them. Throws on a shape we do not understand (fail closed).
 */
export function responseFromAnthropic(raw: unknown, codec = new ToolNameCodec()): ProviderResponse {
  const r = AnthropicResponseSchema.parse(raw);
  const content = r.content
    .map((b) => blockFromWire(b, codec))
    .filter((b): b is ContentBlock => b !== undefined && b.type !== "tool_result");
  return {
    model: r.model,
    message: { role: "assistant", content },
    stopReason: stopReasonFromAnthropic(r.stop_reason),
    usage: usageFromAnthropic(r.usage),
  };
}

/** The inverse, used by fake servers and recorded fixtures. */
export function responseToAnthropic(
  res: ProviderResponse,
  codec = new ToolNameCodec(),
  id = "msg_fixture",
) {
  return {
    id,
    type: "message" as const,
    role: "assistant" as const,
    model: res.model,
    content: res.message.content.map((b) => blockToWire(b, codec)),
    stop_reason: res.stopReason,
    stop_sequence: null,
    usage: usageToAnthropic(res.usage),
  };
}
