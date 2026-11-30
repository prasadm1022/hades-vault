/** Shared fakes for the runtime tests: clock, ids, gateway, approvals, egress, tools, runner. */
import {
  CLEAN_TAINT,
  type ApprovalCard,
  type ApprovalPort,
  type AuthDecision,
  type ClockPort,
  type EgressPort,
  type EgressRequest,
  type EgressResponse,
  type GatewayPort,
  type IdPort,
  type RunInput,
  type Taint,
  type ToolCall,
  type ToolOutcome,
} from "@hades/schemas";
import {
  AgentRunner,
  MemoryEventSink,
  ModelRouter,
  PricingTable,
  ScriptedProvider,
  ToolRegistry,
  type AgentRunnerOptions,
  type LocalTool,
  type RegisteredTool,
  type RunExtras,
  type ScriptStep,
  type ToolContext,
  type ToolExecResult,
  type VaultTool,
} from "../src/index";

export class FakeClock implements ClockPort {
  constructor(public t = Date.parse("2026-11-30T12:00:00.000Z")) {}
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

export class SeqIds implements IdPort {
  private n = 0;
  next(prefix: string): string {
    return `${prefix}_${++this.n}`;
  }
}

/** Table with a priced `scripted/scripted-model`: 1 USD per M input, 5 per M output (micro-dollars). */
export const PRICING = PricingTable.default().with([
  {
    provider: "scripted",
    model: "scripted-model",
    inputPerMTok: 1_000_000,
    outputPerMTok: 5_000_000,
    cacheReadPerMTok: 100_000,
    cacheWritePerMTok: 1_250_000,
    source: "test fixture",
    asOf: "2026-11-30",
    verify: true,
  },
]);

/** Usage of 1000 input and 500 output tokens costs 1000 + 2500 = 3500 micro-dollars here. */
export const USAGE_3500 = { inputTokens: 1000, outputTokens: 500 };

export const ROOTS = ["/workspace"];

/** Gateway fake: allows everything by default, records every call, and is programmable. */
export class FakeGateway implements GatewayPort {
  readonly invokes: { call: ToolCall; token: string }[] = [];
  readonly authorizes: { call: ToolCall; token: string }[] = [];
  readonly reports: {
    call: ToolCall;
    token: string;
    result: { ok: boolean; summary: string; taint?: Taint };
  }[] = [];
  /** Decide a local tool call. Default: allow with the fake roots. */
  onAuthorize: (call: ToolCall, token: string) => AuthDecision | Promise<AuthDecision> = () => ({
    status: "allow",
    constraints: { roots: ROOTS },
  });
  /** Execute a vault tool. Default: an empty ok result. */
  onInvoke: (call: ToolCall, token: string) => ToolOutcome | Promise<ToolOutcome> = () => ({
    status: "ok",
    content: "",
  });
  onReport: () => void | Promise<void> = () => undefined;

  async invoke(call: ToolCall, token: string): Promise<ToolOutcome> {
    this.invokes.push({ call: structuredClone(call), token });
    return this.onInvoke(call, token);
  }
  async authorize(call: ToolCall, token: string): Promise<AuthDecision> {
    this.authorizes.push({ call: structuredClone(call), token });
    return this.onAuthorize(call, token);
  }
  async report(
    call: ToolCall,
    token: string,
    result: { ok: boolean; summary: string; taint?: Taint },
  ): Promise<void> {
    this.reports.push({ call: structuredClone(call), token, result: structuredClone(result) });
    await this.onReport();
  }
}

export function card(
  over: Partial<ApprovalCard> & Pick<ApprovalCard, "id" | "status">,
): ApprovalCard {
  return {
    kind: "reserved-action",
    title: "Approve call",
    summary: "restated by the vault",
    facts: {},
    requestedBy: "run_1",
    requires: { stepUp: false, secondApprover: false },
    createdAt: "2026-11-30T12:00:00.000Z",
    expiresAt: "2026-11-30T13:00:00.000Z",
    ...over,
  };
}

/** Approval port fake: `wait` blocks until the test decides the card. */
export class FakeApprovals implements ApprovalPort {
  readonly waited: string[] = [];
  readonly redeemed: string[] = [];
  private readonly decisions = new Map<string, ApprovalCard["status"]>();
  private readonly waiters = new Map<string, ((c: ApprovalCard) => void)[]>();

  async request(): Promise<ApprovalCard> {
    throw new Error("not used by the runtime");
  }
  async get(id: string): Promise<ApprovalCard | undefined> {
    const s = this.decisions.get(id);
    return s ? card({ id, status: s }) : undefined;
  }
  async list(): Promise<ApprovalCard[]> {
    return [];
  }
  async redeem(): Promise<never> {
    throw new Error("the runtime must never redeem a card; the gateway does");
  }
  private readonly waitStarted = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  private starter(id: string) {
    let s = this.waitStarted.get(id);
    if (!s) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      s = { promise, resolve };
      this.waitStarted.set(id, s);
    }
    return s;
  }
  /** Resolves once the runtime is blocked in `wait(id)`; no polling, no sleeping. */
  whenWaiting(id: string): Promise<void> {
    return this.starter(id).promise;
  }
  wait(id: string, opts?: { signal?: AbortSignal }): Promise<ApprovalCard> {
    this.waited.push(id);
    this.starter(id).resolve();
    const done = this.decisions.get(id);
    if (done) return Promise.resolve(card({ id, status: done }));
    return new Promise<ApprovalCard>((resolve, reject) => {
      const list = this.waiters.get(id) ?? [];
      list.push(resolve);
      this.waiters.set(id, list);
      opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  }
  /** Decide a card now (resolves anyone waiting) or ahead of time. */
  decide(id: string, status: ApprovalCard["status"]): void {
    this.decisions.set(id, status);
    for (const w of this.waiters.get(id) ?? []) w(card({ id, status }));
    this.waiters.delete(id);
  }
}

/** Egress fake that records requests and answers from a queue or a function. */
export class FakeEgress implements EgressPort {
  readonly requests: { req: EgressRequest; token: string }[] = [];
  constructor(
    private readonly answer: (req: EgressRequest, n: number) => Partial<EgressResponse> | Error,
  ) {}
  async fetch(req: EgressRequest, token: string): Promise<EgressResponse> {
    this.requests.push({ req: structuredClone(req), token });
    const a = this.answer(req, this.requests.length);
    if (a instanceof Error) throw a;
    return { status: 200, headers: {}, body: "{}", taint: { tainted: true, sources: [] }, ...a };
  }
}

export function localTool(
  name: string,
  run: (
    args: Record<string, unknown>,
    ctx: ToolContext,
  ) => ToolExecResult | Promise<ToolExecResult>,
  o: {
    actionClass?: LocalTool["spec"]["actionClass"];
    untrusted?: boolean;
    gatewayName?: LocalTool["gatewayName"];
  } = {},
): LocalTool {
  return {
    executor: "local",
    ...(o.untrusted ? { untrusted: true } : {}),
    ...(o.gatewayName ? { gatewayName: o.gatewayName } : {}),
    spec: {
      name,
      description: `test tool ${name}`,
      inputSchema: { type: "object", properties: {} },
      actionClass: o.actionClass ?? "read",
    },
    async execute(args, ctx) {
      return run(args, ctx);
    },
  };
}

export function vaultTool(name: string, o: { untrusted?: boolean } = {}): VaultTool {
  return {
    executor: "vault",
    ...(o.untrusted ? { untrusted: true } : {}),
    spec: {
      name,
      description: `vault tool ${name}`,
      inputSchema: { type: "object", properties: {} },
      actionClass: "read",
    },
  };
}

export const specsOf = (tools: RegisteredTool[]) => tools.map((t) => t.spec);

export function runInput(
  tools: RegisteredTool[] = [],
  over: Partial<RunInput & RunExtras> = {},
): RunInput & RunExtras {
  return {
    runId: "run_1",
    employeeId: "emp_1",
    taskType: "test",
    system: "You are a test agent.",
    task: "Do the task.",
    tools: specsOf(tools),
    token: "tok_test",
    ...over,
  };
}

export interface Rig {
  runner: AgentRunner;
  provider: ScriptedProvider;
  gateway: FakeGateway;
  sink: MemoryEventSink;
  clock: FakeClock;
  registry: ToolRegistry;
  tools: RegisteredTool[];
}

/** A runner over a scripted provider, a fake gateway and an in-memory event sink. */
export function rig(
  steps: ScriptStep[],
  tools: RegisteredTool[] = [],
  over: Partial<AgentRunnerOptions> = {},
): Rig {
  const clock = new FakeClock();
  const provider = new ScriptedProvider(steps);
  const gateway = new FakeGateway();
  const sink = new MemoryEventSink();
  const registry = new ToolRegistry(tools);
  const runner = new AgentRunner({
    models: ModelRouter.single(provider, "scripted-model", { clock, pricing: PRICING }),
    tools: registry,
    gateway,
    clock,
    ids: new SeqIds(),
    pricing: PRICING,
    sink,
    nonce: () => "nonce1",
    ...over,
  });
  return { runner, provider, gateway, sink, clock, registry, tools };
}

export const tainted = (...sources: string[]): Taint => ({ tainted: true, sources });
export { CLEAN_TAINT };

/** All text a provider request carries, for "the model never saw X" assertions. */
export function requestText(req: unknown): string {
  return JSON.stringify(req);
}

/**
 * Provider-shaped credentials for scrubber tests. Each is assembled from parts at call time, so no
 * complete realistic token appears as a literal anywhere in the repository (GitHub push protection
 * blocks those). None is a real credential: the bodies are the word FAKE repeated.
 */
export function fakeTokens() {
  const fake = (n: number): string => "FAKE".repeat(Math.ceil(n / 4)).slice(0, n);
  return {
    /** AWS access key id shape: four letters then sixteen characters. */
    aws: ["AK", "IA", fake(16)].join(""),
    github: ["gh", "p", "_", fake(36)].join(""),
    githubFineGrained: ["github", "pat", fake(40)].join("_"),
    slack: ["xox", "b-", "123456789012-", fake(24)].join(""),
    stripe: ["sk", "live", fake(24)].join("_"),
    anthropic: ["sk", "ant", "api03", fake(40)].join("-"),
    openai: ["sk", fake(40)].join("-"),
    google: ["AI", "za", fake(35)].join(""),
    sendgrid: ["SG", fake(22), fake(43)].join("."),
    jwt: ["eyJ" + fake(12), "eyJ" + fake(12), fake(20)].join("."),
    pem: ["-----BEGIN ", "PRIVATE KEY-----\n", fake(64), "\n-----END ", "PRIVATE KEY-----"].join(
      "",
    ),
    bearerValue: fake(32),
  };
}
