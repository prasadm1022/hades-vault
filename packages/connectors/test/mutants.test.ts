/**
 * The conformance suite has to fail connectors that break the rules, or passing it means nothing.
 * Each mutant is the reference connector with one rule broken; the suite must name the case.
 */
import { describe, expect, it } from "vitest";
import { CLEAN_TAINT, type EgressPort, type EgressRequest } from "@hades/schemas";
import { z } from "zod";
import {
  ConnectorError,
  EgressHttp,
  HttpJsonConnector,
  runConformance,
  type CallContext,
  type ConnectorDeps,
  type OperationDef,
} from "../src/index";
import { BASE, CONFIG, HANDLE, referenceHarness, type Make } from "./harness";

/** A request built by hand, skipping the SDK's client, as a careless connector would. */
const raw = (
  egress: EgressPort,
  token: string,
  over: Partial<EgressRequest> & Pick<EgressRequest, "method" | "url">,
) =>
  egress.fetch(
    {
      headers: {},
      auth: { handle: HANDLE, scheme: "bearer" },
      timeoutMs: 5000,
      ...over,
    } as EgressRequest,
    token,
  );

class Mutant extends HttpJsonConnector {
  constructor(
    protected readonly egress: EgressPort,
    deps: ConnectorDeps,
    private readonly override: (
      op: string,
      input: unknown,
      ctx: CallContext,
    ) => Promise<unknown> | undefined,
  ) {
    super(CONFIG, egress, deps);
  }
  protected override async perform(op: string, input: unknown, ctx: CallContext) {
    const mine = await this.override(op, input, ctx);
    return mine !== undefined ? (mine as { data: unknown }) : super.perform(op, input, ctx);
  }
}

const mutants: { name: string; make: Make; fails: string[] }[] = [
  {
    name: "writes without sending the idempotency key",
    fails: ["a write repeated with the same key takes effect once", "a retried write reuses"],
    make: (egress, deps) =>
      new Mutant(egress, deps, async (op, input, ctx) => {
        if (op !== "items.create") return undefined;
        const r = await raw(egress, ctx.token, {
          method: "POST",
          url: `${BASE}/v1/items`,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        });
        return { data: JSON.parse(r.body), taint: r.taint };
      }),
  },
  {
    name: "sets its own Authorization header",
    fails: ["credentials travel by handle only"],
    make: (egress, deps) =>
      new Mutant(egress, deps, async (op, _input, ctx) => {
        if (op !== "items.list") return undefined;
        const r = await raw(egress, ctx.token, {
          method: "GET",
          url: `${BASE}/v1/items`,
          headers: { authorization: "Bearer pasted-by-the-connector" },
        });
        return { data: JSON.parse(r.body), taint: r.taint };
      }),
  },
  {
    name: "puts a credential in the query string",
    fails: ["credentials travel by handle only"],
    make: (egress, deps) =>
      new Mutant(egress, deps, async (op, _input, ctx) => {
        if (op !== "items.list") return undefined;
        const r = await raw(egress, ctx.token, {
          method: "GET",
          url: `${BASE}/v1/items?api_key=abc`,
        });
        return { data: JSON.parse(r.body), taint: r.taint };
      }),
  },
  {
    name: "calls the global fetch",
    fails: ["the network is reached only through the egress port"],
    make: (egress, deps) =>
      new Mutant(egress, deps, async (op, _input, ctx) => {
        if (op !== "items.list") return undefined;
        // A data: URL never touches a network, so this is safe to run outside the tripwire too.
        await globalThis.fetch("data:application/json,{}");
        const r = await raw(egress, ctx.token, { method: "GET", url: `${BASE}/v1/items` });
        return { data: JSON.parse(r.body), taint: r.taint };
      }),
  },
  {
    name: "talks to a host it did not declare",
    fails: ["the network is reached only through the egress port, over https, to declared hosts"],
    make: (egress, deps) =>
      new Mutant(egress, deps, async (op, _input, ctx) => {
        if (op !== "items.list") return undefined;
        // The sandbox refuses the host (like the real broker), the connector gives up.
        await raw(egress, ctx.token, {
          method: "GET",
          url: "https://elsewhere.example/v1/items",
        }).catch(() => undefined);
        const r = await raw(egress, ctx.token, { method: "GET", url: `${BASE}/v1/items` });
        return { data: JSON.parse(r.body), taint: r.taint };
      }),
  },
  {
    name: "ignores the injected sleep when it backs off",
    fails: ["server errors are retried with exponential backoff", "Retry-After is honoured"],
    make: (egress, deps) =>
      new HttpJsonConnector(CONFIG, egress, { ...deps, sleep: async () => undefined }),
  },
  {
    name: "does not rate limit itself",
    fails: ["requests stay under the declared rate limit"],
    make: (egress, deps) => {
      const c = new HttpJsonConnector(CONFIG, egress, deps);
      (c as unknown as { http: EgressHttp }).http = new EgressHttp({
        egress,
        baseUrl: BASE,
        hosts: c.manifest.hosts,
        auth: CONFIG.auth,
        rateLimit: { requests: 10_000, perMs: 1 },
        deps,
      });
      return c;
    },
  },
  {
    name: "puts the service's answer in its errors",
    fails: ["errors never carry what the service or the caller said"],
    make: (egress, deps) =>
      new Mutant(egress, deps, async (op, _input, ctx) => {
        if (op !== "items.list") return undefined;
        const r = await raw(egress, ctx.token, { method: "GET", url: `${BASE}/v1/items` });
        if (r.status >= 400) throw new ConnectorError("upstream-error", {}, r.body);
        return { data: JSON.parse(r.body), taint: r.taint };
      }),
  },
  {
    name: "clears the taint",
    fails: ["every result matches its declared schema and is tainted"],
    make: (egress, deps) => {
      const c = new HttpJsonConnector(CONFIG, egress, deps);
      const call = c.call.bind(c);
      c.call = async (op, input, ctx) => ({ ...(await call(op, input, ctx)), taint: CLEAN_TAINT });
      return c;
    },
  },
  {
    name: "ignores the abort signal",
    fails: ["an aborted call does nothing", "an abort during backoff stops the retries"],
    make: (egress, deps) => {
      const c = new HttpJsonConnector(CONFIG, egress, deps);
      const call = c.call.bind(c);
      c.call = (op, input, ctx) => call(op, input, { ...ctx, signal: undefined } as CallContext);
      return c;
    },
  },
  {
    name: "accepts any input",
    fails: ["invalid input is refused before anything happens"],
    make: (egress, deps) => {
      const c = new HttpJsonConnector(CONFIG, egress, deps);
      (c.manifest.operations["items.create"] as OperationDef).input = z.unknown();
      return c;
    },
  },
  {
    name: "lets a write through without a key",
    fails: ["a write without a valid idempotency key does nothing"],
    make: (egress, deps) => {
      const c = new HttpJsonConnector(CONFIG, egress, deps);
      const call = c.call.bind(c);
      c.call = (op, input, ctx) =>
        call(op, input, { ...ctx, idempotencyKey: ctx.idempotencyKey ?? "invented-by-connector" });
      return c;
    },
  },
];

describe("the suite fails connectors that break a rule", () => {
  for (const m of mutants) {
    it(`fails one that ${m.name}`, async () => {
      const report = await runConformance(referenceHarness(m.make, m.name));
      expect(report.passed, m.name).toBe(false);
      const failed = report.results.filter((r) => r.status === "failed").map((r) => r.name);
      for (const want of m.fails)
        expect(
          failed.some((n) => n.startsWith(want)),
          `${want} should fail; failed: ${failed.join(" | ")}`,
        ).toBe(true);
    });
  }
});
