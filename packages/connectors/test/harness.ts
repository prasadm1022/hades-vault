/** Shared fixtures: the reference connector wired to the mock sandbox, as a conformance harness. */
import type { EgressPort } from "@hades/schemas";
import {
  HttpJsonConnector,
  MockSandbox,
  installItemsApi,
  type Connector,
  type ConnectorDeps,
  type ConformanceEnv,
  type ConformanceHarness,
} from "../src/index";

export const HANDLE = "hv-secret://sandbox/api-key";
export const HOST = "api.sandbox.example";
export const BASE = `https://${HOST}`;
export const CONFIG = {
  baseUrl: BASE,
  auth: { handle: HANDLE, scheme: "bearer" as const },
  rateLimit: { requests: 3, perMs: 1000 },
};

export type Make = (egress: EgressPort, deps: ConnectorDeps, env: ConformanceEnv) => Connector;

export function referenceHarness(make?: Make, name = "http-json"): ConformanceHarness {
  return {
    name,
    create(env) {
      const sandbox = new MockSandbox({
        host: HOST,
        handle: HANDLE,
        token: env.token,
        time: env.time,
      });
      const api = installItemsApi(
        sandbox,
        ["one", "two", "three", "four", "five"].map((name) => ({ name })),
      );
      const connector = make
        ? make(sandbox, env.deps, env)
        : new HttpJsonConnector(CONFIG, sandbox, env.deps);
      return {
        connector,
        samples: {
          "items.list": {},
          "items.get": { id: "itm_0001" },
          "items.create": { name: "New thing" },
          "items.delete": { id: "itm_0002" },
        },
        invalid: {
          "items.get": [{ id: "../../etc/passwd" }, { id: "" }, {}],
          "items.create": [{ name: "" }, { note: "no name" }, { name: 5 }],
          "items.list": [{ limit: 0 }, { limit: 101 }, { cursor: "" }],
        },
        effects: (op) =>
          op === "items.create"
            ? api.effects.create
            : op === "items.delete"
              ? api.effects.delete
              : 0,
        http: sandbox,
        list: {
          operation: "items.list",
          pageSize: 2,
          ids: () => [...api.items.keys()],
          idOf: (item) => (item as { id: string }).id,
        },
      };
    },
  };
}
