import { z } from "zod";
import { ActionClass, Taint } from "./common.js";

/** Provider-neutral message IR. Anthropic-style content blocks; adapters map to other APIs. */
export const TextBlock = z.object({ type: z.literal("text"), text: z.string() });
export const ToolUseBlock = z.object({
  type: z.literal("tool_use"),
  id: z.string(),
  name: z.string(),
  input: z.record(z.string(), z.unknown()),
});
export const ToolResultBlock = z.object({
  type: z.literal("tool_result"),
  toolUseId: z.string(),
  content: z.string(),
  isError: z.boolean().default(false),
  /** Set when the content came from outside the trust boundary. */
  taint: Taint.optional(),
});
export const ContentBlock = z.discriminatedUnion("type", [
  TextBlock,
  ToolUseBlock,
  ToolResultBlock,
]);
export type ContentBlock = z.infer<typeof ContentBlock>;

export const Message = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.array(ContentBlock),
});
export type Message = z.infer<typeof Message>;

export const ToolSpec = z.object({
  name: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
  description: z.string(),
  /** JSON Schema for the input object. */
  inputSchema: z.record(z.string(), z.unknown()),
  /** Highest action class this tool can perform; the gateway enforces it. */
  actionClass: ActionClass,
});
export type ToolSpec = z.infer<typeof ToolSpec>;

export const Usage = z.object({
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  cacheReadTokens: z.int().nonnegative().default(0),
  cacheWriteTokens: z.int().nonnegative().default(0),
});
export type Usage = z.infer<typeof Usage>;

export const ProviderRequest = z.object({
  model: z.string(),
  system: z.string().optional(),
  messages: z.array(Message),
  tools: z.array(ToolSpec).optional(),
  maxTokens: z.int().positive(),
  temperature: z.number().min(0).max(2).optional(),
  stopSequences: z.array(z.string()).optional(),
});
export type ProviderRequest = z.infer<typeof ProviderRequest>;

export const StopReason = z.enum([
  "end_turn",
  "tool_use",
  "max_tokens",
  "stop_sequence",
  "refusal",
]);
export type StopReason = z.infer<typeof StopReason>;

export const ProviderResponse = z.object({
  model: z.string(),
  message: Message,
  stopReason: StopReason,
  usage: Usage,
});
export type ProviderResponse = z.infer<typeof ProviderResponse>;

/** A tool call as the gateway sees it. */
export const ToolCall = z.object({
  id: z.string(),
  tool: z.string(),
  args: z.record(z.string(), z.unknown()),
  /**
   * Set when retrying a call after a human approved its card. The gateway redeems the card into a
   * single-use receipt itself; the runtime never holds or forges a receipt.
   */
  approvalCardId: z.string().optional(),
});
export type ToolCall = z.infer<typeof ToolCall>;

export const ToolOutcome = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    content: z.string(),
    taint: Taint.optional(),
  }),
  z.object({ status: z.literal("denied"), reason: z.string() }),
  z.object({
    status: z.literal("needs-approval"),
    cardId: z.string(),
    reason: z.string(),
  }),
  z.object({ status: z.literal("error"), message: z.string() }),
]);
export type ToolOutcome = z.infer<typeof ToolOutcome>;
