/** HV-034: the model router. Selection is a pure, table-tested function; the router adds health. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ModelTier, ProviderRequest } from "@hades/schemas";
import {
  AllRoutesFailedError,
  ModelRouter,
  NoRouteError,
  PricingTable,
  ProviderError,
  RouteHealth,
  ScriptedProvider,
  TIER_RANK,
  selectRoutes,
  type ModelRoute,
  type Provider,
  type ScriptTurn,
} from "../src/index";
import { FakeClock, PRICING } from "./helpers";

const stub: Provider = {
  id: "stub",
  complete: () => Promise.reject(new Error("selectRoutes must not call providers")),
};
const route = (id: string, tier: ModelTier, extra: Partial<ModelRoute> = {}): ModelRoute => ({
  id,
  tier,
  provider: stub,
  model: id,
  ...extra,
});
const ALL = [
  route("own-1", "own"),
  route("spec-1", "specialist"),
  route("spec-2", "specialist"),
  route("teach-1", "teacher"),
];
const ids = (r: ModelRoute[]) => r.map((x) => x.id);

describe("selectRoutes (pure table)", () => {
  const table: {
    name: string;
    tier?: ModelTier;
    task?: string;
    policy?: Parameters<typeof selectRoutes>[0]["policy"];
    routes?: ModelRoute[];
    unavailable?: string[];
    expectIds: string[];
    effective?: ModelTier;
  }[] = [
    { name: "no tier and no policy means teacher", expectIds: ["teach-1"], effective: "teacher" },
    {
      name: "the policy's default tier applies when the caller names none",
      policy: { defaultTier: "specialist" },
      expectIds: ["spec-1", "spec-2", "teach-1"],
      effective: "specialist",
    },
    {
      name: "own falls back to specialist, then teacher, keeping route order inside a tier",
      tier: "own",
      expectIds: ["own-1", "spec-1", "spec-2", "teach-1"],
      effective: "own",
    },
    {
      name: "specialist falls back to the teacher only",
      tier: "specialist",
      expectIds: ["spec-1", "spec-2", "teach-1"],
    },
    { name: "the teacher has no fallback", tier: "teacher", expectIds: ["teach-1"] },
    {
      name: "a task type raises a low tier to its minimum",
      tier: "own",
      task: "legal-review",
      policy: { minTierByTask: { "legal-review": "teacher" } },
      expectIds: ["teach-1"],
      effective: "teacher",
    },
    {
      name: "a task type never lowers a higher requested tier",
      tier: "teacher",
      task: "triage",
      policy: { minTierByTask: { triage: "specialist" } },
      expectIds: ["teach-1"],
      effective: "teacher",
    },
    {
      name: "a task type with no rule leaves the tier alone",
      tier: "own",
      task: "other",
      policy: { minTierByTask: { triage: "teacher" } },
      expectIds: ["own-1", "spec-1", "spec-2", "teach-1"],
      effective: "own",
    },
    {
      name: "a tier with no routes is skipped, not an error",
      tier: "own",
      routes: [route("spec-1", "specialist"), route("teach-1", "teacher")],
      expectIds: ["spec-1", "teach-1"],
    },
    {
      name: "unavailable routes are skipped",
      tier: "own",
      unavailable: ["own-1", "spec-1"],
      expectIds: ["spec-2", "teach-1"],
    },
    {
      name: "a policy can change the fallback chain",
      tier: "teacher",
      policy: { fallback: { teacher: ["specialist"] } },
      expectIds: ["teach-1", "spec-1", "spec-2"],
    },
    {
      name: "an empty fallback list means no fallback at all",
      tier: "own",
      policy: { fallback: { own: [] } },
      expectIds: ["own-1"],
    },
    {
      name: "repeated tiers in a chain are tried once",
      tier: "specialist",
      policy: { fallback: { specialist: ["teacher", "teacher", "specialist"] } },
      expectIds: ["spec-1", "spec-2", "teach-1"],
    },
  ];

  it.each(table)("$name", (c) => {
    const sel = selectRoutes({
      ...(c.tier ? { tier: c.tier } : {}),
      taskType: c.task ?? "work",
      routes: c.routes ?? ALL,
      ...(c.policy ? { policy: c.policy } : {}),
      ...(c.unavailable ? { unavailable: new Set(c.unavailable) } : {}),
    });
    expect(ids(sel.candidates)).toEqual(c.expectIds);
    if (c.effective) expect(sel.effectiveTier).toBe(c.effective);
  });

  it("records why a task type changed the tier, for traces", () => {
    const sel = selectRoutes({
      tier: "own",
      taskType: "legal-review",
      routes: ALL,
      policy: { minTierByTask: { "legal-review": "teacher" } },
    });
    expect(sel.requestedTier).toBe("own");
    expect(sel.effectiveTier).toBe("teacher");
    expect(sel.notes.join("\n")).toMatch(/legal-review needs at least teacher/);
  });

  it("fails closed with NoRouteError, carrying the reasons, when nothing is usable", () => {
    const run = () =>
      selectRoutes({
        tier: "teacher",
        taskType: "work",
        routes: ALL,
        unavailable: new Set(["teach-1"]),
      });
    expect(run).toThrow(NoRouteError);
    try {
      run();
    } catch (e) {
      expect((e as NoRouteError).notes).toContain("skipped teach-1: unavailable");
    }
    expect(() => selectRoutes({ taskType: "work", routes: [] })).toThrow(NoRouteError);
  });

  it("never hands out a route the policy excluded: a specialist-only table cannot serve the teacher tier", () => {
    expect(() =>
      selectRoutes({ tier: "teacher", taskType: "work", routes: [route("spec-1", "specialist")] }),
    ).toThrow(NoRouteError);
  });

  describe("cost caps", () => {
    const estimates = new Map([
      ["own-1", 10],
      ["spec-1", 500],
      ["spec-2", 100],
      ["teach-1", 5000],
    ]);
    const pick = (maxUsdMicros: number, est = estimates) =>
      selectRoutes({
        tier: "own",
        taskType: "work",
        routes: ALL,
        cost: { estimates: est, maxUsdMicros },
      });

    it("skips routes whose worst case exceeds the cap and keeps the order of the rest", () => {
      expect(ids(pick(600).candidates)).toEqual(["own-1", "spec-1", "spec-2"]);
      expect(ids(pick(100).candidates)).toEqual(["own-1", "spec-2"]);
    });

    it("allows a worst case exactly equal to the cap", () => {
      expect(ids(pick(5000).candidates)).toEqual(["own-1", "spec-1", "spec-2", "teach-1"]);
    });

    it("refuses when even the cheapest route is over the cap", () => {
      expect(() => pick(5)).toThrow(NoRouteError);
    });

    it("skips a route with no estimate instead of assuming it is free", () => {
      const partial = new Map(estimates);
      partial.delete("spec-1");
      expect(ids(pick(10_000, partial).candidates)).toEqual(["own-1", "spec-2", "teach-1"]);
    });
  });

  it("does not mutate its input and gives the same answer twice (pure)", () => {
    const routes = [...ALL];
    const unavailable = new Set(["spec-1"]);
    const policy = { minTierByTask: { x: "specialist" as ModelTier } };
    const before = JSON.stringify({ ids: ids(routes), u: [...unavailable], policy });
    const a = selectRoutes({ tier: "own", taskType: "x", routes, policy, unavailable });
    const b = selectRoutes({ tier: "own", taskType: "x", routes, policy, unavailable });
    expect(ids(a.candidates)).toEqual(ids(b.candidates));
    expect(a.notes).toEqual(b.notes);
    expect(JSON.stringify({ ids: ids(routes), u: [...unavailable], policy })).toBe(before);
  });

  it("with the default fallback only moves toward more capable tiers (property)", () => {
    const tierArb = fc.constantFrom<ModelTier>("own", "specialist", "teacher");
    fc.assert(
      fc.property(
        fc.array(tierArb, { minLength: 1, maxLength: 8 }),
        tierArb,
        fc.option(tierArb, { nil: undefined }),
        fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
        (tiers, requested, minTier, down) => {
          const routes = tiers.map((t, i) => route(`r${i}`, t));
          const unavailable = new Set(routes.filter((_, i) => down[i]).map((r) => r.id));
          let sel;
          try {
            sel = selectRoutes({
              tier: requested,
              taskType: "t",
              routes,
              ...(minTier ? { policy: { minTierByTask: { t: minTier } } } : {}),
              unavailable,
            });
          } catch (e) {
            expect(e).toBeInstanceOf(NoRouteError);
            return;
          }
          const floor = Math.max(TIER_RANK[requested], minTier ? TIER_RANK[minTier] : 0);
          const ranks = sel.candidates.map((r) => TIER_RANK[r.tier]);
          expect(sel.candidates.length).toBeGreaterThan(0);
          // Nothing below the effective tier, and capability never decreases along the list.
          for (const r of ranks) expect(r).toBeGreaterThanOrEqual(floor);
          expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
          // Only configured, available routes, each at most once.
          for (const c of sel.candidates) expect(unavailable.has(c.id)).toBe(false);
          expect(new Set(ids(sel.candidates)).size).toBe(sel.candidates.length);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("RouteHealth (circuit breaker on an injected clock)", () => {
  it("skips a route after the threshold, for the cooldown, then tries it again", () => {
    const clock = new FakeClock();
    const h = new RouteHealth(clock, { failureThreshold: 2, cooldownMs: 1000 });
    h.failure("a");
    expect([...h.unavailable()]).toEqual([]);
    h.failure("a");
    expect([...h.unavailable()]).toEqual(["a"]);
    clock.advance(999);
    expect(h.unavailable().has("a")).toBe(true);
    clock.advance(1);
    expect(h.unavailable().has("a")).toBe(false);
  });

  it("clears the count on a success, so failures must be consecutive", () => {
    const h = new RouteHealth(new FakeClock(), { failureThreshold: 2, cooldownMs: 1000 });
    h.failure("a");
    h.success("a");
    h.failure("a");
    expect(h.unavailable().size).toBe(0);
  });

  it("tracks routes independently", () => {
    const h = new RouteHealth(new FakeClock(), { failureThreshold: 1 });
    h.failure("a");
    expect([...h.unavailable()]).toEqual(["a"]);
  });
});

describe("ModelRouter", () => {
  const ok = (text: string): ScriptTurn => ({ text, usage: { inputTokens: 10, outputTokens: 5 } });
  const fail = (kind: "server" | "invalid_request" | "rate_limited" = "server"): ScriptTurn => ({
    error: { kind, status: kind === "server" ? 500 : kind === "rate_limited" ? 429 : 400 },
  });
  const req = (): Omit<ProviderRequest, "model" | "maxTokens"> => ({
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  });
  const textOf = (r: { response: { message: { content: { type: string; text?: string }[] } } }) =>
    r.response.message.content.map((b) => b.text ?? "").join("");

  function three(scripts: { own?: ScriptTurn[]; spec?: ScriptTurn[]; teach?: ScriptTurn[] }) {
    const clock = new FakeClock();
    const own = new ScriptedProvider(scripts.own ?? [], { id: "own-p" });
    const spec = new ScriptedProvider(scripts.spec ?? [], { id: "spec-p" });
    const teach = new ScriptedProvider(scripts.teach ?? [], { id: "teach-p" });
    const router = new ModelRouter({
      routes: [
        { id: "own", tier: "own", provider: own, model: "m-own" },
        { id: "spec", tier: "specialist", provider: spec, model: "m-spec" },
        { id: "teach", tier: "teacher", provider: teach, model: "m-teach" },
      ],
      policy: { defaultTier: "teacher" },
      clock,
      health: { failureThreshold: 2, cooldownMs: 10_000 },
    });
    return { router, clock, own, spec, teach };
  }

  it("answers from the requested tier and sends that route's model name", async () => {
    const { router, spec } = three({ spec: [ok("from specialist")] });
    const r = await router.call(req(), { tier: "specialist", taskType: "work", token: "t" });
    expect(textOf(r)).toBe("from specialist");
    expect(r.route.id).toBe("spec");
    expect(spec.requests[0]?.model).toBe("m-spec");
    expect(r.attempts).toEqual([{ route: r.route, ok: true }]);
  });

  it("falls back to the next tier when a route fails, and reports every attempt in order", async () => {
    const { router, own, spec } = three({ own: [fail()], spec: [ok("rescued")] });
    const seen: string[] = [];
    const r = await router.call(req(), {
      tier: "own",
      taskType: "work",
      token: "t",
      onAttempt: (a) => seen.push(`${a.route.id}:${a.ok}`),
    });
    expect(textOf(r)).toBe("rescued");
    expect(r.route.id).toBe("spec");
    expect(seen).toEqual(["own:false", "spec:true"]);
    expect(r.attempts[0]?.error).toMatch(/server/);
    expect(own.requests).toHaveLength(1);
    expect(spec.requests).toHaveLength(1);
  });

  it("walks the whole chain and then throws AllRoutesFailedError listing each try", async () => {
    const { router } = three({ own: [fail()], spec: [fail("rate_limited")], teach: [fail()] });
    const err = await router
      .call(req(), { tier: "own", taskType: "work", token: "t" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AllRoutesFailedError);
    const e = err as AllRoutesFailedError;
    expect(e.attempts.map((a) => [a.route.id, a.ok])).toEqual([
      ["own", false],
      ["spec", false],
      ["teach", false],
    ]);
    // The message names routes and error kinds, never the request body.
    expect(e.message).not.toContain("hi");
  });

  it("does not fall back from the teacher: there is nothing more capable", async () => {
    const { router, own, spec } = three({ teach: [fail()] });
    await expect(router.call(req(), { taskType: "work", token: "t" })).rejects.toBeInstanceOf(
      AllRoutesFailedError,
    );
    expect(own.requests).toHaveLength(0);
    expect(spec.requests).toHaveLength(0);
  });

  it("does not hide a bug behind another model: a non-provider error is thrown as it is", async () => {
    const clock = new FakeClock();
    const boom: Provider = { id: "boom", complete: () => Promise.reject(new TypeError("bug")) };
    const teach = new ScriptedProvider([ok("never asked")]);
    const router = new ModelRouter({
      routes: [
        { id: "spec", tier: "specialist", provider: boom, model: "m" },
        { id: "teach", tier: "teacher", provider: teach, model: "m" },
      ],
      clock,
    });
    await expect(
      router.call(req(), { tier: "specialist", taskType: "work", token: "t" }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(teach.requests).toHaveLength(0);
  });

  it("stops at once on abort and does not count it against the route", async () => {
    const { router, teach } = three({ teach: [ok("later")] });
    const ac = new AbortController();
    ac.abort();
    await expect(
      router.call(req(), { taskType: "work", token: "t", signal: ac.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(teach.requests).toHaveLength(0);
    const r = await router.call(req(), { taskType: "work", token: "t" });
    expect(textOf(r)).toBe("later");
  });

  it("skips a route that failed twice in a row until the cooldown ends, then retries it", async () => {
    const { router, clock, own, spec } = three({
      own: [fail(), fail(), ok("own is back")],
      spec: [ok("s1"), ok("s2"), ok("s3")],
    });
    const call = () => router.call(req(), { tier: "own", taskType: "work", token: "t" });
    expect((await call()).route.id).toBe("spec"); // own fails (1)
    expect((await call()).route.id).toBe("spec"); // own fails (2): tripped
    expect(own.requests).toHaveLength(2);
    expect((await call()).route.id).toBe("spec"); // skipped without a request
    expect(own.requests).toHaveLength(2);
    expect(router.select("own", "work").candidates.map((c) => c.id)).toEqual(["spec", "teach"]);
    clock.advance(10_000);
    expect((await call()).route.id).toBe("own");
    expect(own.requests).toHaveLength(3);
    expect(spec.requests).toHaveLength(3);
  });

  it("does not count a bad request as the route being unhealthy", async () => {
    const { router, own } = three({
      own: [fail("invalid_request"), fail("invalid_request"), ok("fine")],
      spec: [ok("s1"), ok("s2")],
    });
    const call = () => router.call(req(), { tier: "own", taskType: "work", token: "t" });
    await call();
    await call();
    expect((await call()).route.id).toBe("own");
    expect(own.requests).toHaveLength(3);
  });

  it("applies a graduation change on the very next call (no per-employee state)", async () => {
    const { router, own, spec, teach } = three({
      teach: [ok("teacher answer")],
      spec: [ok("specialist answer")],
      own: [ok("own answer")],
    });
    const run = (tier: ModelTier) => router.call(req(), { tier, taskType: "work", token: "t" });
    expect(textOf(await run("teacher"))).toBe("teacher answer");
    expect(textOf(await run("specialist"))).toBe("specialist answer");
    expect(textOf(await run("own"))).toBe("own answer");
    expect([teach.requests.length, spec.requests.length, own.requests.length]).toEqual([1, 1, 1]);
  });

  it("clamps the output limit to the route's ceiling and defaults it when unset", async () => {
    const clock = new FakeClock();
    const p = new ScriptedProvider([ok("a"), ok("b"), ok("c")]);
    const router = new ModelRouter({
      routes: [{ id: "t", tier: "teacher", provider: p, model: "m", maxOutputTokens: 100 }],
      clock,
      defaultMaxTokens: 5000,
    });
    await router.call({ ...req(), maxTokens: 4000 }, { taskType: "w", token: "t" });
    await router.call({ ...req(), maxTokens: 50 }, { taskType: "w", token: "t" });
    await router.call(req(), { taskType: "w", token: "t" });
    expect(p.requests.map((r) => r.maxTokens)).toEqual([100, 50, 100]);
  });

  describe("with a cost cap", () => {
    const price = (model: string, per: number) => ({
      provider: "p",
      model,
      inputPerMTok: per,
      outputPerMTok: per,
      cacheReadPerMTok: 0,
      cacheWritePerMTok: 0,
      source: "test",
      asOf: "2026-11-30",
      verify: true,
    });
    const build = () => {
      const cheap = new ScriptedProvider([ok("cheap")], { id: "p" });
      const dear = new ScriptedProvider([ok("dear")], { id: "p" });
      const router = new ModelRouter({
        routes: [
          { id: "dear", tier: "specialist", provider: dear, model: "dear" },
          { id: "cheap", tier: "specialist", provider: cheap, model: "cheap" },
        ],
        clock: new FakeClock(),
        pricing: new PricingTable({
          currency: "USD",
          unit: "micro-dollars per million tokens",
          prices: [price("dear", 1_000_000_000), price("cheap", 1_000_000)],
        }),
      });
      return { router, cheap, dear };
    };

    it("skips a route whose worst case is over the cap and uses one that fits", async () => {
      const { router, cheap, dear } = build();
      const r = await router.call(
        { ...req(), maxTokens: 1000 },
        {
          tier: "specialist",
          taskType: "w",
          token: "t",
          maxCostUsdMicros: 100_000,
        },
      );
      expect(textOf(r)).toBe("cheap");
      expect(dear.requests).toHaveLength(0);
      expect(cheap.requests).toHaveLength(1);
    });

    it("refuses with NoRouteError when nothing fits the cap", async () => {
      const { router } = build();
      await expect(
        router.call(
          { ...req(), maxTokens: 1000 },
          {
            tier: "specialist",
            taskType: "w",
            token: "t",
            maxCostUsdMicros: 1,
          },
        ),
      ).rejects.toBeInstanceOf(NoRouteError);
    });

    it("needs a pricing table rather than guessing", async () => {
      const p = new ScriptedProvider([ok("x")]);
      const router = new ModelRouter({
        routes: [{ id: "t", tier: "teacher", provider: p, model: "m" }],
        clock: new FakeClock(),
      });
      await expect(
        router.call(req(), { taskType: "w", token: "t", maxCostUsdMicros: 10 }),
      ).rejects.toThrow(/pricing table/);
    });
  });

  describe("as a ModelPort for planners and judges", () => {
    it("needs a token source, because the port carries no token", async () => {
      const { router } = three({});
      await expect(
        router.complete(
          { model: "ignored", messages: req().messages, maxTokens: 10 },
          { purpose: "plan" },
        ),
      ).rejects.toThrow(/tokenFor/);
    });

    it("asks tokenFor for a token, routes by purpose and tier, and ignores the caller's model", async () => {
      const clock = new FakeClock();
      const spec = new ScriptedProvider([ok("planned")], { id: "spec-p" });
      const asked: unknown[] = [];
      const router = new ModelRouter({
        routes: [{ id: "spec", tier: "specialist", provider: spec, model: "real-model" }],
        policy: { defaultTier: "specialist" },
        clock,
        tokenFor: (ctx) => {
          asked.push(ctx);
          return "tok_for_plan";
        },
      });
      const res = await router.complete(
        { model: "caller-preference", messages: req().messages, maxTokens: 10 },
        { employeeId: "emp_1", ticketId: "tkt_1", tier: "specialist", purpose: "plan" },
      );
      expect(res.message.content).toEqual([{ type: "text", text: "planned" }]);
      expect(spec.requests[0]?.model).toBe("real-model");
      expect(asked).toEqual([{ employeeId: "emp_1", ticketId: "tkt_1", purpose: "plan" }]);
    });
  });

  it("rejects an empty route list and duplicate route ids at construction", () => {
    const clock = new FakeClock();
    expect(() => new ModelRouter({ routes: [], clock })).toThrow(/at least one route/);
    expect(
      () => new ModelRouter({ routes: [route("a", "teacher"), route("a", "own")], clock }),
    ).toThrow(/duplicate route id/);
  });

  it("possibleRoutes ignores health, so a price check covers routes that are only cooling down", async () => {
    const { router } = three({ own: [fail(), fail()], spec: [ok("a"), ok("b")] });
    const call = () => router.call(req(), { tier: "own", taskType: "w", token: "t" });
    await call();
    await call();
    expect(router.select("own", "w").candidates.map((c) => c.id)).toEqual(["spec", "teach"]);
    expect(router.possibleRoutes("own", "w").map((c) => c.id)).toEqual(["own", "spec", "teach"]);
  });

  it("ModelRouter.single serves one teacher route and prices it from the default table", () => {
    const p = new ScriptedProvider([]);
    const r = ModelRouter.single(p, "scripted-model", { clock: new FakeClock(), pricing: PRICING });
    expect(r.routes).toHaveLength(1);
    expect(r.routes[0]).toMatchObject({ tier: "teacher", model: "scripted-model" });
    expect(() => r.possibleRoutes(undefined, "w")).not.toThrow();
  });

  it("surfaces a ProviderError instance from the last attempt only inside AllRoutesFailedError", async () => {
    const clock = new FakeClock();
    const bad: Provider = {
      id: "bad",
      complete: () =>
        Promise.reject(new ProviderError({ kind: "auth", providerId: "bad", message: "no key" })),
    };
    const router = new ModelRouter({
      routes: [{ id: "t", tier: "teacher", provider: bad, model: "m" }],
      clock,
    });
    const err = await router.call(req(), { taskType: "w", token: "t" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AllRoutesFailedError);
    expect((err as AllRoutesFailedError).message).toMatch(/auth/);
  });
});
