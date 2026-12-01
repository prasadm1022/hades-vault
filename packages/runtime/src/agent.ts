/**
 * The agent loop: call the model, run its tool calls through the gateway, feed the results back,
 * and stop on completion, budget, abort, a human-approval wait or a failure guard. Implements
 * `AgentRunnerPort`.
 *
 * How a tool call is executed, by the tool's `executor`:
 * - `vault`: `gateway.invoke`. The gateway checks policy and runs it (for example `net.fetch`).
 * - `local`: `gateway.authorize` first. Only on `allow` does the runtime run the tool, with the
 *   constraints (roots, hosts) the gateway returned; the outcome goes back through
 *   `gateway.report` so the gateway can audit it and track taint. If the report cannot be
 *   delivered the result is withheld from the model and the run stops (fail closed).
 * - `internal`: runs in-process with no gateway round trip; only `search_archive`, which reads the
 *   run's own archived transcript.
 *
 * Every result is scrubbed, clipped, and, when it came from outside the trust boundary, wrapped
 * in the untrusted envelope and merged into the run's taint before the model sees it.
 *
 * Approvals: a `needs-approval` outcome either stops the run (the default; the card id is in the
 * result) or, when an `ApprovalPort` is supplied, pauses the run until the card is decided and
 * retries the call once with `approvalCardId`. The runtime never holds or forges a receipt.
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  CLEAN_TAINT,
  Id,
  ModelTier as ModelTierSchema,
  RunBudget as RunBudgetSchema,
  Taint as TaintSchema,
  ToolSpec as ToolSpecSchema,
  mergeTaint,
  newId,
  type AgentRunnerPort,
  type ApprovalPort,
  type ClockPort,
  type GatewayPort,
  type IdPort,
  type Message,
  type ProviderRequest,
  type RunInput,
  type RunResult,
  type Taint,
  type ToolCall,
  type ToolSpec,
  type Usage,
} from "@hades/schemas";
import { ContextArchive, compactMessages, estimateTokens, type Summarizer } from "./compaction";
import type { SpendLedger } from "./cost/ledger";
import { PricingTable, UnknownModelPriceError, ZERO_USAGE, addUsage } from "./cost/pricing";
import { wrapUntrusted, RUNTIME_SYSTEM_NOTE } from "./envelope";
import { AbortError, clip, isAbortError } from "./errors";
import {
  scrubDeep,
  type RunEvent,
  type RunEventInput,
  type RunEventSink,
  NULL_SINK,
} from "./events";
import { FailureGuard, pruneTools, type GuardOptions, type GuardTrip } from "./guard";
import { AllRoutesFailedError, NoRouteError, type ModelRouter } from "./router";
import { composeScrubbers, patternScrubber, type Scrubber } from "./scrub";
import { createArchiveTool, SEARCH_ARCHIVE } from "./tools/archive";
import { runPreflight, type ScrapePreflight } from "./tools/preflight";
import {
  type InternalTool,
  type RegisteredTool,
  type ToolContext,
  type ToolExecResult,
  type ToolRegistry,
} from "./tools/registry";

export interface CompactionConfig {
  /** Tokens allowed for system prompt, tool specs and messages together. */
  budgetTokens: number;
  keepRecent?: number;
  targetRatio?: number;
  estimator?: (text: string) => number;
  summarize?: Summarizer;
}

export interface AgentRunnerOptions {
  models: ModelRouter;
  /** Implementations for every tool a run may be offered. */
  tools: ToolRegistry;
  gateway: GatewayPort;
  clock?: ClockPort;
  /** Ids for archive segments. */
  ids?: IdPort;
  /** Defaults to the table shipped in pricing.json. Every route a run can use must be priced. */
  pricing?: PricingTable;
  /** Receives each priced model call, for per-employee and per-month totals. */
  ledger?: SpendLedger;
  sink?: RunEventSink;
  /**
   * The vault's scrubber, which knows every stored secret value. Runs before the built-in pattern
   * scrubber, which catches credential shapes the vault scrubber was not told about.
   */
  scrub?: Scrubber;
  /**
   * Supplying an approval port turns on wait-then-retry: the run pauses on a `needs-approval`
   * outcome until the card is decided. Without it the run stops and reports the card id.
   */
  approvals?: ApprovalPort;
  /** Output ceiling per model call. Default 4096. */
  maxTokens?: number;
  temperature?: number;
  /** Tool calls from one model turn that may run at once. Default 4. */
  maxParallelTools?: number;
  /** Tool results are cut to this many characters after scrubbing. Default 100 000. */
  maxResultChars?: number;
  compaction?: CompactionConfig | false;
  /** `false` turns the guard off. */
  guard?: (GuardOptions & { onTrip?: (trip: GuardTrip, runId: string) => void }) | false;
  /** Opt-in: drop tool specs the model has not used after this many turns. */
  pruning?: { afterTurns: number } | false;
  /** Source of envelope nonces. Must be unpredictable; injectable for tests. */
  nonce?: () => string;
  /**
   * Asked, before the gateway, about every host a call to a fetch or browser tool (or any tool
   * given a URL) is about to touch. A refusal means the call is not made, and it never reaches
   * vaultd. The policy behind it (the site-terms register) is the caller's; the runtime imports
   * none. Default: none, which allows. Fail closed: a throw or a malformed answer refuses.
   */
  scrapePreflight?: ScrapePreflight;
}

/** Run-level extras a caller may pass beside the port's `RunInput`. */
export interface RunExtras {
  /** Tools the run's skills require. Pruning never removes them. */
  requiredTools?: string[];
}

export interface AgentRunResult extends RunResult {
  /** Short machine-readable reason, the same as the `run-end` event's. */
  reason: string;
  toolCalls: number;
  /** Scrubbed, clipped description of what went wrong, when the run did not succeed. */
  error?: string;
}

const RunInputSchema = z.object({
  runId: Id,
  employeeId: Id,
  ticketId: Id.optional(),
  taskType: z.string().min(1).max(100),
  system: z.string(),
  task: z.string().min(1),
  tools: z.array(ToolSpecSchema).max(256),
  tier: ModelTierSchema.optional(),
  token: z.string().min(1),
  budget: RunBudgetSchema.optional(),
  taint: TaintSchema.optional(),
  requiredTools: z.array(z.string()).optional(),
});

const SYSTEM_CLOCK: ClockPort = { now: () => new Date() };
const SYSTEM_IDS: IdPort = { next: (prefix) => newId(prefix) };
const randomNonce = (): string => randomBytes(12).toString("hex");

export class AgentRunner implements AgentRunnerPort {
  constructor(private readonly o: AgentRunnerOptions) {}

  async run(input: RunInput & RunExtras): Promise<AgentRunResult> {
    // Throws on malformed input: that is a bug in the caller, not a run outcome.
    const parsed = RunInputSchema.parse(input);
    return new RunSession(this.o, parsed, input.signal).execute();
  }
}

type Parsed = z.output<typeof RunInputSchema>;

type Outcome = RunResult["outcome"];

/** How a run ended, before it is turned into a result. */
interface Ending {
  outcome: Outcome;
  reason: string;
  error?: string;
}

/** What one tool call came to, before scrubbing and wrapping. */
interface End {
  status: "ok" | "error" | "denied" | "needs-approval";
  content: string;
  /** True when the content came from the tool (or its server), not from our own wording. */
  fromTool: boolean;
  taint?: Taint;
  cardId?: string;
}

interface CallRecord {
  block: Extract<Message["content"][number], { type: "tool_result" }>;
  status: End["status"];
  use: { name: string; input: Record<string, unknown> };
  cardId?: string;
  aborted?: boolean;
}

type Gate =
  | { kind: "ran"; end: End }
  | { kind: "allow"; constraints: ToolContext["constraints"]; receiptId?: string }
  | { kind: "deny"; reason: string }
  | { kind: "approval"; cardId: string; reason: string };

/** Rejects with AbortError as soon as the signal fires, even if the work ignores the signal. */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => undefined);
    return Promise.reject(new AbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new AbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** Run `fn` over `items` with at most `limit` in flight, starting in order. Results keep order. */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

const textOf = (m: Message): string =>
  m.content
    .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n");

const sameTaint = (a: Taint, b: Taint): boolean =>
  a.tainted === b.tainted &&
  a.sources.length === b.sources.length &&
  a.sources.every((s) => b.sources.includes(s));

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

class RunSession {
  private seq = 0;
  private messages: Message[];
  private usage: Usage = ZERO_USAGE;
  private costMicros = 0;
  private turns = 0;
  private toolCalls = 0;
  private taint: Taint;
  private lastText = "";
  private readonly archive = new ContextArchive();
  private readonly guard: FailureGuard | undefined;
  private readonly used = new Set<string>();
  private readonly signal: AbortSignal;
  private readonly clock: ClockPort;
  private readonly ids: IdPort;
  private readonly pricing: PricingTable;
  private readonly sink: RunEventSink;
  private readonly scrub: Scrubber;

  /** A copy of `m` with secrets removed from its text and from every string in tool-call input. */
  private scrubMessage(m: Message): Message {
    const deep = (v: unknown): unknown => {
      if (typeof v === "string") return this.scrub(v);
      if (Array.isArray(v)) return v.map(deep);
      if (v !== null && typeof v === "object")
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)]));
      return v;
    };
    return {
      ...m,
      content: m.content.map((b) =>
        b.type === "text"
          ? { ...b, text: this.scrub(b.text) }
          : b.type === "tool_use"
            ? { ...b, input: deep(b.input) as Record<string, unknown> }
            : b,
      ),
    };
  }
  private readonly system: string;
  private readonly archiveTool: InternalTool = createArchiveTool();
  private offeredNames = new Set<string>();
  private fatal: { reason: string; message: string } | undefined;
  private pendingCardId: string | undefined;
  private trip: GuardTrip | undefined;
  private ended = false;

  constructor(
    private readonly o: AgentRunnerOptions,
    private readonly input: Parsed,
    signal: AbortSignal | undefined,
  ) {
    this.signal = signal ?? new AbortController().signal;
    this.clock = o.clock ?? SYSTEM_CLOCK;
    this.ids = o.ids ?? SYSTEM_IDS;
    this.pricing = o.pricing ?? PricingTable.default();
    this.sink = o.sink ?? NULL_SINK;
    this.scrub = composeScrubbers(o.scrub, patternScrubber);
    this.system = `${input.system}\n\n${RUNTIME_SYSTEM_NOTE}`;
    this.taint = input.taint
      ? { tainted: input.taint.tainted, sources: input.taint.sources }
      : CLEAN_TAINT;
    this.messages = [{ role: "user", content: [{ type: "text", text: input.task }] }];
    this.guard = o.guard === false ? undefined : new FailureGuard(o.guard ?? {});
  }

  // --- events ---------------------------------------------------------------------------------

  private emit(e: RunEventInput): void {
    const full = {
      ...e,
      runId: this.input.runId,
      seq: this.seq++,
      at: this.clock.now().toISOString(),
    } as RunEvent;
    // Every string in every event passes the scrubber, whichever field it landed in.
    const safe = scrubDeep(full, this.scrub) as RunEvent;
    try {
      this.sink.emit(safe);
    } catch {
      // A broken sink must not break a run.
    }
  }

  private clipArgs(args: unknown): unknown {
    return scrubDeep(args, (s) =>
      this.scrub(s.length > 2000 ? `${s.slice(0, 2000)}[clipped ${s.length - 2000} chars]` : s),
    );
  }

  // --- the run --------------------------------------------------------------------------------

  async execute(): Promise<AgentRunResult> {
    this.emit({
      type: "run-start",
      employeeId: this.input.employeeId,
      ...(this.input.ticketId ? { ticketId: this.input.ticketId } : {}),
      taskType: this.input.taskType,
      ...(this.input.tier ? { tier: this.input.tier } : {}),
      tools: this.input.tools.map((t) => t.name),
      taint: this.taint,
    });
    let ending: Ending;
    try {
      ending = (await this.preflight()) ?? (await this.loop());
    } catch (e) {
      ending =
        isAbortError(e) || this.signal.aborted
          ? { outcome: "aborted", reason: "aborted" }
          : { outcome: "failure", reason: "internal-error", error: clip(errText(e)) };
    }
    return this.finish(ending);
  }

  private finish(ending: Ending): AgentRunResult {
    if (this.ended) throw new Error("run already ended");
    this.ended = true;
    const finalText = this.scrub(this.lastText);
    const error = ending.error !== undefined ? clip(this.scrub(ending.error), 500) : undefined;
    const result: AgentRunResult = {
      runId: this.input.runId,
      outcome: ending.outcome,
      reason: ending.reason,
      finalText,
      usage: this.usage,
      costUsdMicros: this.costMicros,
      turns: this.turns,
      toolCalls: this.toolCalls,
      taint: this.taint,
      ...(this.pendingCardId ? { pendingCardId: this.pendingCardId } : {}),
      ...(error !== undefined ? { error } : {}),
    };
    this.emit({
      type: "run-end",
      outcome: ending.outcome,
      reason: ending.reason,
      turns: this.turns,
      toolCalls: this.toolCalls,
      usage: this.usage,
      costUsdMicros: this.costMicros,
      taint: this.taint,
      finalText: clip(finalText, 4000),
      ...(this.pendingCardId ? { pendingCardId: this.pendingCardId } : {}),
    });
    return result;
  }

  /** Configuration problems are found before any model call or spend. */
  private async preflight(): Promise<Ending | undefined> {
    const names = new Set<string>();
    for (const t of this.input.tools) {
      if (t.name === SEARCH_ARCHIVE)
        return {
          outcome: "failure",
          reason: "bad-tools",
          error: `${SEARCH_ARCHIVE} is added by the runner; do not offer it`,
        };
      if (names.has(t.name))
        return { outcome: "failure", reason: "bad-tools", error: `tool offered twice: ${t.name}` };
      names.add(t.name);
      if (!this.o.tools.has(t.name))
        return {
          outcome: "failure",
          reason: "tool-not-registered",
          error: `tool ${t.name} is offered to the run but has no implementation`,
        };
    }
    let routes;
    try {
      routes = this.o.models.possibleRoutes(this.input.tier, this.input.taskType);
    } catch (e) {
      if (e instanceof NoRouteError)
        return { outcome: "failure", reason: "no-route", error: e.message };
      throw e;
    }
    for (const r of routes)
      if (!this.pricing.has(r.provider.id, r.model))
        return {
          outcome: "failure",
          reason: "unpriced-model",
          error: new UnknownModelPriceError(r.provider.id, r.model).message,
        };
    return undefined;
  }

  private async loop(): Promise<Ending> {
    const budget = this.input.budget ?? {};
    const maxTokens = this.o.maxTokens ?? 4096;
    for (;;) {
      if (this.signal.aborted) return { outcome: "aborted", reason: "aborted" };
      if (budget.maxCostUsdMicros !== undefined && this.costMicros >= budget.maxCostUsdMicros)
        return { outcome: "budget-exceeded", reason: "max-cost" };

      const specsForSize = this.offeredSpecs(this.turns + 1);
      if (!(await this.compactIfNeeded(specsForSize)))
        return {
          outcome: "failure",
          reason: "context-overflow",
          error: "the conversation does not fit the token budget even after compaction",
        };
      const specs = this.offeredSpecs(this.turns + 1);
      this.offeredNames = new Set(specs.map((s) => s.name));

      this.turns++;
      const turn = this.turns;
      const req: Omit<ProviderRequest, "model" | "maxTokens"> & { maxTokens: number } = {
        system: this.system,
        messages: this.messages,
        ...(specs.length ? { tools: specs } : {}),
        maxTokens,
        ...(this.o.temperature !== undefined ? { temperature: this.o.temperature } : {}),
      };
      let routed;
      try {
        routed = await raceAbort(
          this.o.models.call(req, {
            ...(this.input.tier ? { tier: this.input.tier } : {}),
            taskType: this.input.taskType,
            token: this.input.token,
            signal: this.signal,
            onAttempt: (a) => {
              if (a.ok) return;
              this.emit({
                type: "model-call",
                turn,
                provider: a.route.provider.id,
                model: a.route.model,
                tier: a.route.tier,
                ok: false,
                ...(a.error !== undefined ? { error: a.error } : {}),
              });
            },
          }),
          this.signal,
        );
      } catch (e) {
        if (isAbortError(e) || this.signal.aborted)
          return { outcome: "aborted", reason: "aborted" };
        if (e instanceof AllRoutesFailedError)
          return { outcome: "failure", reason: "provider-error", error: e.message };
        if (e instanceof NoRouteError)
          return { outcome: "failure", reason: "no-route", error: e.message };
        throw e;
      }

      const { response, route } = routed;
      const callCost = this.pricing.price(route.provider.id, route.model, response.usage);
      this.usage = addUsage(this.usage, response.usage);
      this.costMicros += callCost;
      this.o.ledger?.record({
        runId: this.input.runId,
        employeeId: this.input.employeeId,
        at: this.clock.now(),
        usdMicros: callCost,
      });
      const uses = response.message.content.filter(
        (b): b is Extract<typeof b, { type: "tool_use" }> => b.type === "tool_use",
      );
      this.emit({
        type: "model-call",
        turn,
        provider: route.provider.id,
        model: route.model,
        tier: route.tier,
        ok: true,
        stopReason: response.stopReason,
        usage: response.usage,
        costUsdMicros: callCost,
        toolUses: uses.length,
      });
      this.emit({ type: "usage", usage: this.usage, costUsdMicros: this.costMicros });
      // The history goes back to the model on every turn, so it must not carry a value the model
      // wrote (in its text or in a tool call's arguments). The calls themselves run from the
      // original `response.message`; only the recorded copy is scrubbed.
      this.messages.push(this.scrubMessage(response.message));
      this.lastText = textOf(response.message);

      if (response.stopReason === "refusal") return { outcome: "failure", reason: "refusal" };
      // A reply cut off by the token limit may hold half a tool call: never run it.
      if (response.stopReason === "max_tokens")
        return {
          outcome: "failure",
          reason: "max_tokens",
          error: "the model's reply was cut off by the output token limit",
        };
      if (uses.length === 0) {
        if (response.stopReason === "tool_use")
          return {
            outcome: "failure",
            reason: "bad-response",
            error: "the model reported tool use but returned no tool call",
          };
        return { outcome: "success", reason: response.stopReason };
      }
      if (new Set(uses.map((u) => u.id)).size !== uses.length)
        return {
          outcome: "failure",
          reason: "bad-response",
          error: "the model returned duplicate tool call ids",
        };

      // Budgets. Tool calls that cannot be paid for or followed by another turn are not run.
      if (budget.maxTurns !== undefined && turn >= budget.maxTurns)
        return { outcome: "budget-exceeded", reason: "max-turns" };
      if (budget.maxCostUsdMicros !== undefined && this.costMicros >= budget.maxCostUsdMicros)
        return { outcome: "budget-exceeded", reason: "max-cost" };
      if (budget.maxToolCalls !== undefined && this.toolCalls + uses.length > budget.maxToolCalls)
        return { outcome: "budget-exceeded", reason: "max-tool-calls" };
      this.toolCalls += uses.length;

      const records = await mapLimit(uses, this.o.maxParallelTools ?? 4, (u) =>
        this.executeCall(u, turn),
      );
      this.messages.push({ role: "user", content: records.map((r) => r.block) });

      if (this.signal.aborted) return { outcome: "aborted", reason: "aborted" };
      if (this.fatal)
        return { outcome: "failure", reason: this.fatal.reason, error: this.fatal.message };
      const pending = records.find((r) => r.status === "needs-approval");
      if (pending) {
        this.pendingCardId = pending.cardId;
        return { outcome: "needs-approval", reason: "needs-approval" };
      }
      this.applyGuard(records);
      if (this.trip)
        return {
          outcome: "failure",
          reason: "loop-guard",
          error:
            this.trip.reason === "identical-failures"
              ? `${this.trip.tool} failed ${this.trip.failures} times with the same arguments`
              : `${this.trip.failures} tool calls in a row were denied`,
        };
    }
  }

  // --- compaction and tool offers -------------------------------------------------------------

  private offeredSpecs(turn: number): ToolSpec[] {
    let specs = this.input.tools;
    if (this.o.pruning)
      specs = pruneTools(specs, {
        afterTurns: this.o.pruning.afterTurns,
        turn,
        used: this.used,
        ...(this.input.requiredTools ? { required: new Set(this.input.requiredTools) } : {}),
      });
    if (this.archive.size > 0) specs = [...specs, this.archiveTool.spec];
    return specs;
  }

  /** False when the conversation cannot be made to fit. */
  private async compactIfNeeded(specs: ToolSpec[]): Promise<boolean> {
    const c = this.o.compaction;
    if (!c) return true;
    const est = c.estimator ?? estimateTokens;
    const withArchive = this.archive.size > 0 ? specs : [...specs, this.archiveTool.spec];
    const r = await compactMessages(this.messages, {
      budgetTokens: c.budgetTokens,
      fixedTokens: est(this.system) + est(JSON.stringify(withArchive)),
      ...(c.keepRecent !== undefined ? { keepRecent: c.keepRecent } : {}),
      ...(c.targetRatio !== undefined ? { targetRatio: c.targetRatio } : {}),
      ...(c.summarize ? { summarize: c.summarize } : {}),
      estimator: est,
      archive: this.archive,
      newId: () => this.ids.next("arc"),
      now: () => this.clock.now(),
    });
    if (r.compacted) {
      this.messages = r.messages;
      this.emit({
        type: "compaction",
        archiveIds: r.archiveId ? [r.archiveId] : [],
        tokensBefore: r.tokensBefore,
        tokensAfter: r.tokensAfter,
      });
    }
    return r.fits;
  }

  // --- tool calls -----------------------------------------------------------------------------

  private lookup(name: string): RegisteredTool | undefined {
    if (!this.offeredNames.has(name)) return undefined;
    if (name === SEARCH_ARCHIVE) return this.archiveTool;
    return this.o.tools.get(name);
  }

  private async executeCall(
    use: { id: string; name: string; input: Record<string, unknown> },
    turn: number,
  ): Promise<CallRecord> {
    const record = (end: End, tool: RegisteredTool | undefined, startedAt: number): CallRecord => {
      const aborted = this.signal.aborted && end.status === "error";
      // Taint: what the executor reported, plus everything an untrusted tool says, errors included.
      let taint = end.taint;
      if (end.fromTool && tool?.untrusted)
        taint = mergeTaint(taint ?? CLEAN_TAINT, { tainted: true, sources: [`tool:${use.name}`] });
      if (!end.fromTool) taint = undefined;
      const tainted = taint?.tainted === true;
      // Scrub first, then clip: clipping first could leave a fragment of a secret the scrubber
      // would no longer recognise.
      const plain = clip(this.scrub(end.content), this.o.maxResultChars ?? 100_000);
      const content =
        tainted && taint
          ? wrapUntrusted(plain, taint.sources, (this.o.nonce ?? randomNonce)())
          : plain;
      if (tainted && taint) this.growTaint(taint, use.name, use.id);
      this.emit({
        type: "tool-result",
        turn,
        callId: use.id,
        tool: use.name,
        status: end.status,
        summary: clip(plain, 300),
        tainted,
        durationMs: Math.max(0, this.clock.now().getTime() - startedAt),
      });
      return {
        block: {
          type: "tool_result",
          toolUseId: use.id,
          content,
          isError: end.status !== "ok",
          ...(tainted && taint ? { taint } : {}),
        },
        status: end.status,
        use: { name: use.name, input: use.input },
        ...(end.cardId ? { cardId: end.cardId } : {}),
        ...(aborted ? { aborted } : {}),
      };
    };

    if (this.signal.aborted) {
      // Not started: no gateway call, no events beyond this result.
      return {
        block: { type: "tool_result", toolUseId: use.id, content: "aborted", isError: true },
        status: "error",
        use: { name: use.name, input: use.input },
        aborted: true,
      };
    }
    const startedAt = this.clock.now().getTime();
    const tool = this.lookup(use.name);
    this.emit({
      type: "tool-call",
      turn,
      callId: use.id,
      tool: use.name,
      args: this.clipArgs(use.input),
      executor: tool?.executor === "vault" ? "vault" : "local",
    });
    let end: End;
    try {
      end = tool
        ? await this.runTool(use, tool)
        : {
            status: "error",
            fromTool: false,
            content: `tool ${clip(use.name, 80)} is not available in this run`,
          };
    } catch (e) {
      if (isAbortError(e) || this.signal.aborted)
        end = { status: "error", fromTool: false, content: "aborted" };
      else {
        end = {
          status: "error",
          fromTool: false,
          content: `tool failed: ${clip(errText(e), 200)}`,
        };
      }
    }
    if (tool) this.used.add(use.name);
    return record(end, tool, startedAt);
  }

  private async runTool(
    use: { id: string; name: string; input: Record<string, unknown> },
    tool: RegisteredTool,
  ): Promise<End> {
    if (tool.executor === "internal") return this.runInternal(use, tool);

    const refused = await this.preflightRefusal(use);
    if (refused) return refused;

    const gname =
      tool.executor === "local" && tool.gatewayName ? await tool.gatewayName(use.input) : use.name;
    const gate = (cardId?: string): Promise<Gate> => this.gate(use, tool, gname, cardId);

    let g = await gate();
    if (g.kind === "approval") {
      const waited = await this.handleApproval(use, g.cardId);
      if (waited.end) return waited.end;
      g = await gate(g.cardId);
      if (g.kind === "approval")
        return {
          status: "error",
          fromTool: false,
          content: "the approval was not accepted for this call; it was not run",
        };
      if (g.kind === "allow" || g.kind === "ran")
        this.emit({
          type: "approval",
          callId: use.id,
          tool: use.name,
          cardId: waited.cardId,
          status: "consumed",
        });
    }
    if (g.kind === "deny")
      return { status: "denied", fromTool: false, content: `denied: ${g.reason}` };
    if (g.kind === "ran") return g.end;
    // Only a local tool is ever `allow`ed (vault tools come back as `ran`).
    if (tool.executor !== "local")
      return {
        status: "error",
        fromTool: false,
        content: "the gateway answered with an unexpected decision",
      };

    // Local tool, allowed: run it with the gateway's constraints, then report the outcome.
    const gcall: ToolCall = { id: use.id, tool: gname, args: use.input };
    const ctx: ToolContext = {
      runId: this.input.runId,
      employeeId: this.input.employeeId,
      call: { id: use.id, tool: use.name, args: use.input },
      authorizedTool: gname,
      constraints: g.constraints,
      ...(g.receiptId ? { receiptId: g.receiptId } : {}),
      signal: this.signal,
      archive: this.archive,
    };
    let exec: ToolExecResult;
    try {
      exec = await raceAbort(tool.execute(use.input, ctx), this.signal);
    } catch (e) {
      if (isAbortError(e) || this.signal.aborted) throw e;
      exec = { content: `tool failed: ${clip(errText(e), 200)}`, isError: true };
    }
    const taint =
      exec.taint?.tainted || tool.untrusted
        ? mergeTaint(exec.taint ?? CLEAN_TAINT, {
            tainted: true,
            sources: tool.untrusted ? [`tool:${use.name}`] : [],
          })
        : undefined;
    try {
      await this.o.gateway.report(gcall, this.input.token, {
        ok: exec.isError !== true,
        summary: clip(this.scrub(exec.content), 500),
        ...(taint ? { taint } : {}),
      });
    } catch {
      // The gateway tracks taint and audits from this report. Without it the output must not
      // reach the model, and the run cannot be trusted to continue.
      this.fatal = {
        reason: "gateway-error",
        message: "the gateway could not record a tool result; the result was withheld",
      };
      return {
        status: "error",
        fromTool: false,
        content: "the gateway could not record this result, so it was withheld",
      };
    }
    return {
      status: exec.isError ? "error" : "ok",
      fromTool: true,
      content: exec.content,
      ...(taint ? { taint } : {}),
    };
  }

  /** The site check, before any gateway round trip: a refused host opens no card either. */
  private async preflightRefusal(use: {
    name: string;
    input: Record<string, unknown>;
  }): Promise<End | undefined> {
    const preflight = this.o.scrapePreflight;
    if (!preflight) return undefined;
    const r = await raceAbort(
      runPreflight(preflight, use.input, {
        runId: this.input.runId,
        employeeId: this.input.employeeId,
        ...(this.input.ticketId ? { ticketId: this.input.ticketId } : {}),
        taskType: this.input.taskType,
        tool: use.name,
      }),
      this.signal,
    );
    if (r.ok) return undefined;
    return {
      status: "denied",
      fromTool: false,
      content: `denied: ${clip(this.scrub(r.reason), 200)}`,
    };
  }

  private async runInternal(
    use: { id: string; name: string; input: Record<string, unknown> },
    tool: InternalTool,
  ): Promise<End> {
    const ctx: ToolContext = {
      runId: this.input.runId,
      employeeId: this.input.employeeId,
      call: { id: use.id, tool: use.name, args: use.input },
      authorizedTool: use.name,
      constraints: {},
      signal: this.signal,
      archive: this.archive,
    };
    let exec: ToolExecResult;
    try {
      exec = await raceAbort(tool.execute(use.input, ctx), this.signal);
    } catch (e) {
      if (isAbortError(e) || this.signal.aborted) throw e;
      exec = { content: `tool failed: ${clip(errText(e), 200)}`, isError: true };
    }
    return {
      status: exec.isError ? "error" : "ok",
      fromTool: true,
      content: exec.content,
      ...(exec.taint?.tainted ? { taint: exec.taint } : {}),
    };
  }

  /** One gateway round trip. A thrown gateway error stops the run and the call does not run. */
  private async gate(
    use: { id: string; name: string; input: Record<string, unknown> },
    tool: RegisteredTool,
    gname: string,
    cardId?: string,
  ): Promise<Gate> {
    const call: ToolCall = {
      id: use.id,
      tool: gname,
      args: use.input,
      ...(cardId ? { approvalCardId: cardId } : {}),
    };
    try {
      if (tool.executor === "vault") {
        const out = await raceAbort(this.o.gateway.invoke(call, this.input.token), this.signal);
        switch (out.status) {
          case "ok":
            return {
              kind: "ran",
              end: {
                status: "ok",
                fromTool: true,
                content: out.content,
                ...(out.taint ? { taint: out.taint } : {}),
              },
            };
          case "error":
            return { kind: "ran", end: { status: "error", fromTool: false, content: out.message } };
          case "denied":
            return { kind: "deny", reason: out.reason };
          case "needs-approval":
            return { kind: "approval", cardId: out.cardId, reason: out.reason };
        }
      }
      const d = await raceAbort(this.o.gateway.authorize(call, this.input.token), this.signal);
      switch (d.status) {
        case "allow":
          return {
            kind: "allow",
            constraints: d.constraints,
            ...(d.receiptId ? { receiptId: d.receiptId } : {}),
          };
        case "deny":
          return { kind: "deny", reason: d.reason };
        case "needs-approval":
          return { kind: "approval", cardId: d.cardId, reason: d.reason };
      }
    } catch (e) {
      if (isAbortError(e) || this.signal.aborted) throw e;
      this.fatal = {
        reason: "gateway-error",
        message: `the gateway could not be reached: ${clip(errText(e), 150)}`,
      };
      return {
        kind: "ran",
        end: {
          status: "error",
          fromTool: false,
          content: "the gateway could not be reached; the call was not run",
        },
      };
    }
  }

  /**
   * A call hit an approval card. Without an approval port the call stops here and the run ends
   * with the card id. With one, wait for the human and report whether to retry.
   */
  private async handleApproval(
    use: { id: string; name: string },
    cardId: string,
  ): Promise<{ end?: End; cardId: string }> {
    this.emit({ type: "approval", callId: use.id, tool: use.name, cardId, status: "pending" });
    const port = this.o.approvals;
    if (!port)
      return {
        cardId,
        end: {
          status: "needs-approval",
          fromTool: false,
          cardId,
          content: `this call needs human approval (card ${cardId}); it was not run`,
        },
      };
    this.emit({ type: "approval", callId: use.id, tool: use.name, cardId, status: "waiting" });
    let status: string;
    try {
      const card = await raceAbort(port.wait(cardId, { signal: this.signal }), this.signal);
      status = card.status;
    } catch (e) {
      if (isAbortError(e) || this.signal.aborted) throw e;
      return {
        cardId,
        end: {
          status: "error",
          fromTool: false,
          content: "the approval could not be checked; the call was not run",
        },
      };
    }
    const known = ["approved", "denied", "expired", "consumed"] as const;
    const shown = (known as readonly string[]).includes(status)
      ? (status as (typeof known)[number])
      : "denied";
    this.emit({ type: "approval", callId: use.id, tool: use.name, cardId, status: shown });
    if (status === "approved") return { cardId };
    // Denied, expired, already used, or anything unexpected: the answer is no.
    return {
      cardId,
      end: {
        status: "denied",
        fromTool: false,
        content: `denied: the approval card was ${shown === "approved" ? "not usable" : shown}`,
      },
    };
  }

  // --- taint and guard ------------------------------------------------------------------------

  private growTaint(t: Taint, tool: string, callId: string): void {
    const next = mergeTaint(this.taint, t);
    if (sameTaint(next, this.taint)) return;
    this.taint = next;
    this.emit({ type: "taint", taint: next, tool, callId });
  }

  private applyGuard(records: CallRecord[]): void {
    if (!this.guard || this.trip) return;
    for (const r of records) {
      if (r.aborted) continue;
      const t = this.guard.record(
        { tool: r.use.name, args: r.use.input },
        r.status === "ok"
          ? { ok: true }
          : { ok: false, kind: r.status === "denied" ? "denied" : "error" },
      );
      if (t && !this.trip) {
        this.trip = t;
        this.emit({ type: "guard", reason: t.reason, tool: t.tool, failures: t.failures });
        const g = this.o.guard;
        if (g && g.onTrip) {
          try {
            g.onTrip(t, this.input.runId);
          } catch {
            // A broken hook must not change how the run ends.
          }
        }
      }
    }
  }
}
