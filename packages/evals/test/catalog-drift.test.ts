import {
  calendarManifest,
  connectorCatalogEntries,
  mailReadManifest,
  mailSendManifest,
} from "@hades/connectors";
import {
  DRAFT_PR_CLASS,
  DRAFT_PR_RESERVED,
  DRAFT_PR_TOOL,
  createBuiltinTools,
  createDraftPrTool,
} from "@hades/runtime";
import type { EgressPort } from "@hades/schemas";
import { isReserved } from "@hades/schemas";
import { defaultCatalog } from "@hades/vaultd";
import { describe, expect, it } from "vitest";

/**
 * vaultd's catalog is the authority on what a tool does to the world, and it lives inside the
 * trust boundary, so it cannot import the packages that define the tools. This test may: it
 * compares vaultd's table with the real definitions, so a tool added or reclassified on the
 * other side cannot quietly end up unknown (and so `irreversible`) or, worse, in a weaker class.
 */

const catalog = defaultCatalog();
const noEgress: EgressPort = {
  fetch: () => Promise.reject(new Error("the drift test makes no request")),
};

describe("connectors", () => {
  for (const manifest of [mailReadManifest, mailSendManifest, calendarManifest]) {
    it(`${manifest.id}: every operation is in vaultd's catalog with the class it declares`, () => {
      const entries = connectorCatalogEntries(manifest);
      expect(entries.length).toBeGreaterThan(0);
      for (const e of entries) {
        expect(catalog.has(e.name), e.name).toBe(true);
        expect(catalog.classify({ tool: e.name, args: {} }), e.name).toBe(e.actionClass);
        expect(catalog.isUntrustedOutput(e.name), e.name).toBe(e.untrustedOutput);
      }
    });
  }

  it("anything that sends, publishes or creates an event on someone else's behalf is reserved", () => {
    for (const m of [mailSendManifest, calendarManifest]) {
      for (const e of connectorCatalogEntries(m).filter((x) => x.actionClass !== "read")) {
        expect(isReserved(catalog.classify({ tool: e.name, args: {} })), e.name).toBe(true);
      }
    }
  });
});

describe("git.draft_pr", () => {
  it("is classified as the tool says it must be, and its spec agrees", () => {
    expect(DRAFT_PR_TOOL).toBe("git.draft_pr");
    expect(catalog.classify({ tool: DRAFT_PR_TOOL, args: {} })).toBe(DRAFT_PR_CLASS);
    const tool = createDraftPrTool({
      egress: noEgress,
      token: "unused",
      credential: "hv-secret://github/token",
      repos: ["acme/app"],
    });
    expect(tool.spec.name).toBe(DRAFT_PR_TOOL);
    // The spec's class is advice for the model; it must still match the authoritative one.
    expect(tool.spec.actionClass).toBe(catalog.classify({ tool: DRAFT_PR_TOOL, args: {} }));
  });

  it("the actions next to it that the runtime never offers are reserved, in the stated class", () => {
    for (const [tool, want] of Object.entries(DRAFT_PR_RESERVED)) {
      expect(catalog.classify({ tool, args: {} }), tool).toBe(want);
      expect(isReserved(want), tool).toBe(true);
    }
  });
});

describe("the runtime's built-in tools", () => {
  // These two are classified per call (the method, the subcommand), so their spec states the worst
  // case and vaultd's answer for empty arguments is lower by design.
  const PER_CALL = new Set(["git", "net.fetch"]);
  const order = ["read", "write-local", "write-external", "money", "trading", "credential"];
  const rank = (c: string): number => {
    const i = order.indexOf(c);
    return i < 0 ? order.length : i; // cloud-resource, publish, irreversible: the top
  };

  it("none is unknown to vaultd, and none is advertised as safer than vaultd rates it", () => {
    const tools = createBuiltinTools({
      memory: { read: async () => [], write: async () => "" } as never,
    });
    expect(tools.length).toBeGreaterThan(5);
    for (const t of tools) {
      const name = t.spec.name;
      expect(catalog.has(name), `${name} is in vaultd's catalog`).toBe(true);
      if (PER_CALL.has(name)) continue;
      const real = catalog.classify({ tool: name, args: {} });
      expect(
        rank(real),
        `${name}: spec ${t.spec.actionClass}, vaultd ${real}`,
      ).toBeGreaterThanOrEqual(rank(t.spec.actionClass));
    }
  });
});
