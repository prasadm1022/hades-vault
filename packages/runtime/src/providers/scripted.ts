import {
  type ContentBlock,
  ProviderRequest as ProviderRequestSchema,
  type ProviderRequest,
  type ProviderResponse,
  type StopReason,
  type Usage,
} from "@hades/schemas";
import { AbortError, ProviderError, type ProviderErrorKind } from "../errors";
import type { Provider, ProviderCallOptions } from "../provider";

/** What a scripted turn may check about the request it answers. */
export interface ScriptExpectation {
  model?: string;
  /** Every listed tool name must be offered. */
  toolsInclude?: string[];
  /** The newest user message must contain this substring (in text or tool results). */
  lastUserIncludes?: string;
  /** Arbitrary predicate; return a string to fail with that reason. */
  check?: (req: ProviderRequest) => true | string;
}

export interface ScriptTurn {
  text?: string | string[];
  toolUses?: { name: string; input?: Record<string, unknown>; id?: string }[];
  stopReason?: StopReason;
  usage?: Partial<Usage>;
  /** Make this turn fail with a ProviderError instead of answering. */
  error?: { kind: ProviderErrorKind; status?: number; message?: string };
  expect?: ScriptExpectation;
  /** Wait for this promise before answering (lets tests hold a call open to test abort). */
  hold?: Promise<void>;
}

export type ScriptStep = ScriptTurn | ((req: ProviderRequest, index: number) => ScriptTurn);

export class ScriptMismatchError extends Error {
  override readonly name = "ScriptMismatchError";
}

export interface ScriptedProviderOptions {
  id?: string;
  model?: string;
  /**
   * Strict (default): requests must pass zod validation and every `expect`, and running past the
   * end of the script throws. Non-strict ignores expectations and repeats the last turn.
   */
  strict?: boolean;
}

const ZERO: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

function lastUserText(req: ProviderRequest): string {
  const m = [...req.messages].reverse().find((x) => x.role === "user");
  return (m?.content ?? [])
    .map((b) => (b.type === "text" ? b.text : b.type === "tool_result" ? b.content : ""))
    .join("\n");
}

/** Deterministic provider that plays a list of turns. Drives the test suite and the offline demo. */
export class ScriptedProvider implements Provider {
  readonly id: string;
  /** Every request received, in order, for assertions. */
  readonly requests: ProviderRequest[] = [];
  private readonly steps: ScriptStep[];
  private readonly o: ScriptedProviderOptions;
  private cursor = 0;

  constructor(steps: ScriptStep[], opts: ScriptedProviderOptions = {}) {
    this.steps = steps;
    this.o = opts;
    this.id = opts.id ?? "scripted";
  }

  get remaining(): number {
    return Math.max(0, this.steps.length - this.cursor);
  }

  async complete(req: ProviderRequest, opts: ProviderCallOptions): Promise<ProviderResponse> {
    const strict = this.o.strict ?? true;
    if (opts.signal?.aborted) throw new AbortError();
    if (strict) ProviderRequestSchema.parse(req);
    this.requests.push(structuredClone(req));
    const index = this.cursor;
    let step = this.steps[index];
    if (step === undefined) {
      if (strict || this.steps.length === 0)
        throw new ScriptMismatchError(
          `script exhausted: request #${index + 1} has no scripted turn`,
        );
      step = this.steps[this.steps.length - 1]!;
    } else this.cursor++;
    const turn = typeof step === "function" ? step(req, index) : step;
    if (strict && turn.expect) this.checkExpect(turn.expect, req, index);
    if (turn.hold) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(new AbortError());
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        turn.hold!.then(() => {
          opts.signal?.removeEventListener("abort", onAbort);
          resolve();
        }, reject);
      });
    }
    if (turn.error)
      throw new ProviderError({
        kind: turn.error.kind,
        providerId: this.id,
        message: turn.error.message ?? "scripted error",
        ...(turn.error.status !== undefined ? { status: turn.error.status } : {}),
      });
    const content: ContentBlock[] = [];
    for (const t of turn.text === undefined
      ? []
      : Array.isArray(turn.text)
        ? turn.text
        : [turn.text])
      content.push({ type: "text", text: t });
    (turn.toolUses ?? []).forEach((u, i) =>
      content.push({
        type: "tool_use",
        id: u.id ?? `toolu_s${index + 1}_${i + 1}`,
        name: u.name,
        input: u.input ?? {},
      }),
    );
    return {
      model: this.o.model ?? req.model ?? "scripted-model",
      message: { role: "assistant", content },
      stopReason: turn.stopReason ?? (turn.toolUses?.length ? "tool_use" : "end_turn"),
      usage: { ...ZERO, ...turn.usage },
    };
  }

  private checkExpect(e: ScriptExpectation, req: ProviderRequest, index: number): void {
    const fail = (why: string) => {
      throw new ScriptMismatchError(`request #${index + 1}: ${why}`);
    };
    if (e.model !== undefined && req.model !== e.model)
      fail(`expected model ${e.model}, got ${req.model}`);
    for (const t of e.toolsInclude ?? [])
      if (!(req.tools ?? []).some((s) => s.name === t)) fail(`expected tool ${t} to be offered`);
    if (e.lastUserIncludes !== undefined && !lastUserText(req).includes(e.lastUserIncludes))
      fail(`last user message does not include ${JSON.stringify(e.lastUserIncludes)}`);
    if (e.check) {
      const r = e.check(req);
      if (r !== true) fail(r);
    }
  }
}
