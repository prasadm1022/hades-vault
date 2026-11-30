/**
 * Model router. Chooses which brain does a piece of work (the external teacher, a self-hosted
 * specialist, or the employee's own model) from the employee's graduation tier, the task type,
 * cost and availability, and falls back automatically when a tier fails.
 *
 * Two layers:
 * - `selectRoutes` is a pure function: same inputs, same ordered candidate list. All policy is
 *   here and it is table-tested.
 * - `ModelRouter` applies it per call, tries the candidates in order, tracks route health with an
 *   injected clock (a failing route is skipped for a cooldown), and implements `ModelPort`.
 *
 * The router holds no per-employee state: the tier arrives with each call, so a graduation change
 * takes effect on the employee's next run. The agent loop passes the run's tier on every call, so
 * a run keeps the tier it started with.
 */
import type {
  ClockPort,
  Id,
  ModelPort,
  ModelTier,
  ProviderRequest,
  ProviderResponse,
} from "@hades/schemas";
import { estimateTokens } from "./compaction";
import type { PricingTable } from "./cost/pricing";
import { AbortError, clip, isAbortError, isProviderError } from "./errors";
import type { Provider } from "./provider";

/** Capability order: a higher rank is the more capable (and more trusted) brain. */
export const TIER_RANK: Readonly<Record<ModelTier, number>> = { own: 0, specialist: 1, teacher: 2 };

export interface ModelRoute {
  /** Stable id for logs and health tracking, for example "anthropic/claude-x". */
  id: string;
  tier: ModelTier;
  provider: Provider;
  /** The model name sent to the provider, and the key in the pricing table. */
  model: string;
  /** Ceiling for the output tokens of one call; the request's `maxTokens` is clamped to it. */
  maxOutputTokens?: number;
}

export interface RouterPolicy {
  /** Tier used when the caller names none. Default "teacher". */
  defaultTier: ModelTier;
  /**
   * Task types that need at least this tier. The requested tier is raised to it, never lowered,
   * so policy can only send work to a more capable brain.
   */
  minTierByTask?: Readonly<Record<string, ModelTier>>;
  /**
   * Tiers to try after the effective tier fails, in order. Default: own falls back to specialist
   * then teacher, specialist falls back to teacher, teacher has none. Fallback moves toward more
   * capable tiers only unless a policy says otherwise.
   */
  fallback?: Readonly<Partial<Record<ModelTier, readonly ModelTier[]>>>;
}

export const DEFAULT_FALLBACK: Readonly<Record<ModelTier, readonly ModelTier[]>> = {
  own: ["specialist", "teacher"],
  specialist: ["teacher"],
  teacher: [],
};

export interface SelectInput {
  /** The tier the employee's graduation level asks for. */
  tier?: ModelTier;
  taskType: string;
  routes: readonly ModelRoute[];
  policy?: Partial<RouterPolicy>;
  /** Route ids that are in cooldown or otherwise not usable right now. */
  unavailable?: ReadonlySet<string>;
  /** Worst-case cost per route id in micro-dollars, with the cap it is compared against. */
  cost?: { estimates: ReadonlyMap<string, number>; maxUsdMicros: number };
}

export interface Selection {
  requestedTier: ModelTier;
  /** The tier after the task-type minimum was applied. */
  effectiveTier: ModelTier;
  /** Routes to try, first to last. Never empty. */
  candidates: ModelRoute[];
  /** Why the list looks the way it does, for traces and error messages. */
  notes: string[];
}

export class NoRouteError extends Error {
  override readonly name = "NoRouteError";
  constructor(
    message: string,
    readonly notes: string[],
  ) {
    super(message);
  }
}

/** Every candidate failed. `attempts` lists each try in order; none carries a request body. */
export class AllRoutesFailedError extends Error {
  override readonly name = "AllRoutesFailedError";
  constructor(readonly attempts: AttemptInfo[]) {
    super(
      `all model routes failed: ${attempts
        .map((a) => `${a.route.id} (${a.error ?? "error"})`)
        .join("; ")}`,
    );
  }
}

const maxTier = (a: ModelTier, b: ModelTier): ModelTier => (TIER_RANK[a] >= TIER_RANK[b] ? a : b);

/**
 * The ordered list of routes to try. Pure. Throws `NoRouteError` when nothing is usable
 * (fail closed: the caller is never silently handed a route the policy excluded).
 */
export function selectRoutes(input: SelectInput): Selection {
  const policy = input.policy ?? {};
  const requestedTier = input.tier ?? policy.defaultTier ?? "teacher";
  const min = policy.minTierByTask?.[input.taskType];
  const effectiveTier = min ? maxTier(requestedTier, min) : requestedTier;
  const notes: string[] = [];
  if (effectiveTier !== requestedTier)
    notes.push(`task type ${input.taskType} needs at least ${min}: ${requestedTier} -> ${min}`);

  const chain: ModelTier[] = [
    effectiveTier,
    ...(policy.fallback?.[effectiveTier] ?? DEFAULT_FALLBACK[effectiveTier]),
  ];
  const seenTier = new Set<ModelTier>();
  const candidates: ModelRoute[] = [];
  for (const tier of chain) {
    if (seenTier.has(tier)) continue;
    seenTier.add(tier);
    const routes = input.routes.filter((r) => r.tier === tier);
    if (!routes.length) notes.push(`no route configured for tier ${tier}`);
    for (const r of routes) {
      if (input.unavailable?.has(r.id)) {
        notes.push(`skipped ${r.id}: unavailable`);
        continue;
      }
      if (input.cost) {
        const est = input.cost.estimates.get(r.id);
        if (est === undefined) {
          notes.push(`skipped ${r.id}: no cost estimate`);
          continue;
        }
        if (est > input.cost.maxUsdMicros) {
          notes.push(`skipped ${r.id}: worst case ${est} exceeds cap ${input.cost.maxUsdMicros}`);
          continue;
        }
      }
      candidates.push(r);
    }
  }
  if (!candidates.length)
    throw new NoRouteError(
      `no usable model route for tier ${effectiveTier} and task type ${input.taskType}`,
      notes,
    );
  return { requestedTier, effectiveTier, candidates, notes };
}

// --- health ---------------------------------------------------------------------------------

export interface HealthOptions {
  /** Consecutive failures before a route is skipped. Default 2. */
  failureThreshold?: number;
  /** How long a tripped route is skipped. Default 30 s. */
  cooldownMs?: number;
}

/**
 * Per-route circuit breaker. After `failureThreshold` consecutive failures the route is skipped
 * for `cooldownMs`; after that it is tried again, and one success clears the count.
 */
export class RouteHealth {
  private readonly state = new Map<string, { failures: number; until: number }>();
  private readonly threshold: number;
  private readonly cooldown: number;

  constructor(
    private readonly clock: ClockPort,
    o: HealthOptions = {},
  ) {
    this.threshold = Math.max(1, o.failureThreshold ?? 2);
    this.cooldown = Math.max(0, o.cooldownMs ?? 30_000);
  }

  success(id: string): void {
    this.state.delete(id);
  }

  failure(id: string): void {
    const cur = this.state.get(id) ?? { failures: 0, until: 0 };
    cur.failures++;
    if (cur.failures >= this.threshold) cur.until = this.clock.now().getTime() + this.cooldown;
    this.state.set(id, cur);
  }

  unavailable(): Set<string> {
    const now = this.clock.now().getTime();
    const out = new Set<string>();
    for (const [id, s] of this.state) if (s.until > now) out.add(id);
    return out;
  }
}

// --- the router -----------------------------------------------------------------------------

export interface AttemptInfo {
  route: ModelRoute;
  ok: boolean;
  /** Short error text (no request body) when `ok` is false. */
  error?: string;
}

export interface RouterCallContext {
  tier?: ModelTier;
  taskType: string;
  /** Capability token forwarded to the provider's egress call. */
  token: string;
  signal?: AbortSignal;
  /** Skip routes whose worst-case cost for this call exceeds the cap. Needs a pricing table. */
  maxCostUsdMicros?: number;
  /** Called after each try, successful or not, in order. */
  onAttempt?: (a: AttemptInfo) => void;
}

export interface RoutedResult {
  response: ProviderResponse;
  route: ModelRoute;
  selection: Selection;
  attempts: AttemptInfo[];
}

export interface ModelRouterOptions {
  routes: ModelRoute[];
  policy?: Partial<RouterPolicy>;
  clock: ClockPort;
  health?: HealthOptions;
  /** Needed only for cost caps. */
  pricing?: PricingTable;
  /**
   * Token for `ModelPort.complete`, which has no token parameter (planners and judges run outside
   * a worker run). The CLI supplies one issued by vaultd for the purpose.
   */
  tokenFor?: (ctx: { employeeId?: Id; ticketId?: Id; purpose: string }) => string | Promise<string>;
  /** Default output ceiling when a request does not set one. */
  defaultMaxTokens?: number;
}

/** Errors that say the route is unhealthy, as opposed to the request being bad. */
const UNHEALTHY_KINDS: ReadonlySet<string> = new Set([
  "rate_limited",
  "overloaded",
  "server",
  "network",
  "timeout",
  "auth",
  "not_found",
  "bad_response",
]);

export class ModelRouter implements ModelPort {
  private readonly health: RouteHealth;
  private readonly seen = new Set<string>();

  constructor(private readonly o: ModelRouterOptions) {
    if (!o.routes.length) throw new Error("ModelRouter needs at least one route");
    for (const r of o.routes) {
      if (this.seen.has(r.id)) throw new Error(`duplicate route id: ${r.id}`);
      this.seen.add(r.id);
    }
    this.health = new RouteHealth(o.clock, o.health);
  }

  /** One route in the teacher tier: the usual setup for tests and single-model runs. */
  static single(
    provider: Provider,
    model: string,
    o: { clock: ClockPort; pricing?: PricingTable; tier?: ModelTier },
  ): ModelRouter {
    return new ModelRouter({
      routes: [{ id: `${provider.id}/${model}`, tier: o.tier ?? "teacher", provider, model }],
      policy: { defaultTier: o.tier ?? "teacher" },
      clock: o.clock,
      ...(o.pricing ? { pricing: o.pricing } : {}),
    });
  }

  get routes(): readonly ModelRoute[] {
    return this.o.routes;
  }

  /** The candidates for a tier and task type right now, ignoring cost. Pure apart from health. */
  select(tier: ModelTier | undefined, taskType: string): Selection {
    return selectRoutes({
      ...(tier ? { tier } : {}),
      taskType,
      routes: this.o.routes,
      ...(this.o.policy ? { policy: this.o.policy } : {}),
      unavailable: this.health.unavailable(),
    });
  }

  /**
   * Candidates for a tier and task type with health ignored: every route that could ever serve
   * the call. Used to check up front that all of them have a price.
   */
  possibleRoutes(tier: ModelTier | undefined, taskType: string): ModelRoute[] {
    return selectRoutes({
      ...(tier ? { tier } : {}),
      taskType,
      routes: this.o.routes,
      ...(this.o.policy ? { policy: this.o.policy } : {}),
    }).candidates;
  }

  async call(
    req: Omit<ProviderRequest, "model" | "maxTokens"> & { maxTokens?: number },
    ctx: RouterCallContext,
  ): Promise<RoutedResult> {
    if (ctx.signal?.aborted) throw new AbortError();
    const maxTokens = req.maxTokens ?? this.o.defaultMaxTokens ?? 4096;
    let cost: SelectInput["cost"];
    if (ctx.maxCostUsdMicros !== undefined) {
      const pricing = this.o.pricing;
      if (!pricing) throw new Error("a cost cap needs a pricing table on the router");
      const inputTokens = estimateTokens(JSON.stringify({ ...req, maxTokens }));
      const estimates = new Map<string, number>();
      for (const r of this.o.routes)
        estimates.set(
          r.id,
          pricing.price(r.provider.id, r.model, {
            inputTokens,
            outputTokens: Math.min(maxTokens, r.maxOutputTokens ?? maxTokens),
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          }),
        );
      cost = { estimates, maxUsdMicros: ctx.maxCostUsdMicros };
    }
    const selection = selectRoutes({
      ...(ctx.tier ? { tier: ctx.tier } : {}),
      taskType: ctx.taskType,
      routes: this.o.routes,
      ...(this.o.policy ? { policy: this.o.policy } : {}),
      unavailable: this.health.unavailable(),
      ...(cost ? { cost } : {}),
    });

    const attempts: AttemptInfo[] = [];
    for (const route of selection.candidates) {
      if (ctx.signal?.aborted) throw new AbortError();
      try {
        const response = await route.provider.complete(
          {
            ...req,
            model: route.model,
            maxTokens: Math.min(maxTokens, route.maxOutputTokens ?? maxTokens),
          },
          { token: ctx.token, ...(ctx.signal ? { signal: ctx.signal } : {}) },
        );
        this.health.success(route.id);
        const a: AttemptInfo = { route, ok: true };
        attempts.push(a);
        ctx.onAttempt?.(a);
        return { response, route, selection, attempts };
      } catch (e) {
        if (isAbortError(e) || ctx.signal?.aborted) throw e;
        // Only provider failures fall back. Anything else is a bug (a mismatched script, a
        // programming error) and must not be hidden behind another model's answer.
        if (!isProviderError(e)) throw e;
        if (UNHEALTHY_KINDS.has(e.kind)) this.health.failure(route.id);
        const a: AttemptInfo = { route, ok: false, error: clip(e.message, 300) };
        attempts.push(a);
        ctx.onAttempt?.(a);
      }
    }
    throw new AllRoutesFailedError(attempts);
  }

  /** `ModelPort`: a single model call routed by tier, for planners, judges and distillers. */
  async complete(
    req: ProviderRequest,
    ctx: { employeeId?: Id; ticketId?: Id; tier?: ModelTier; purpose: string },
  ): Promise<ProviderResponse> {
    if (!this.o.tokenFor)
      throw new Error("ModelRouter.complete needs `tokenFor` (ModelPort calls carry no token)");
    const token = await this.o.tokenFor({
      ...(ctx.employeeId ? { employeeId: ctx.employeeId } : {}),
      ...(ctx.ticketId ? { ticketId: ctx.ticketId } : {}),
      purpose: ctx.purpose,
    });
    // `req.model` is the caller's preference only; the router decides which model answers.
    const { model: _ignored, ...rest } = req;
    const r = await this.call(rest, {
      ...(ctx.tier ? { tier: ctx.tier } : {}),
      taskType: ctx.purpose,
      token,
    });
    return r.response;
  }
}
