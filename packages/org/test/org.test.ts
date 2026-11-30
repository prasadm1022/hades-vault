/** The package as other packages see it: `createOrg`, its public exports and its dependencies. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as api from "../src/index";
import { SopDefinition } from "../src/index";
import { makeWorld } from "./world";

describe("createOrg", () => {
  it("wires every part over one store and one set of ports", () => {
    const w = makeWorld();
    const o = w.org;
    expect(o.deps.store).toBe(w.store);
    for (const part of [
      "cards",
      "roles",
      "definitions",
      "intake",
      "hr",
      "budgets",
      "conflicts",
      "vetoes",
      "signoff",
      "sop",
    ] as const)
      expect(o[part], part).toBeDefined();
    expect(typeof o.applyDecision).toBe("function");
  });

  it("takes its role registry and SOP definitions from a pack", () => {
    const roles = new api.RoleRegistry();
    const definitions = new api.SopRegistry();
    const w = makeWorld({ org: { roles, definitions } });
    expect(w.org.roles).toBe(roles);
    expect(w.org.definitions).toBe(definitions);
  });

  it("applies only cards org made, and says so for a card with no decision handler", async () => {
    const w = makeWorld();
    await expect(w.org.applyDecision("card_nobody")).rejects.toMatchObject({ code: "not-found" });
    const routing = await w.org.cards.create({
      purpose: "routing",
      kind: "other",
      subjectId: "goal_1",
      tool: "org.route",
      args: {},
      title: "t",
      summary: "s",
      facts: {},
    });
    w.approvals.decide(routing.id, "approved", "user");
    await expect(w.org.applyDecision(routing.id)).rejects.toMatchObject({ code: "invalid-state" });
  });

  it("starts nothing by itself: no model, no runner and no token issuer are needed to build it", () => {
    expect(() =>
      makeWorld({ deps: { runner: undefined, tokens: undefined, model: undefined } }),
    ).not.toThrow();
  });
});

describe("public API", () => {
  it("exports what the CLI and the packs build on", () => {
    const need = [
      // wiring and errors
      "createOrg",
      "OrgError",
      "DEFAULT_CARD_TTL_SECONDS",
      // stores
      "MemoryOrgStore",
      "SqliteOrgStore",
      "ORG_MIGRATIONS",
      "COLLECTION_NAMES",
      // data packs provide
      "RoleRegistry",
      "BUILTIN_ROLES",
      "SopDefinition",
      "SopStageSpec",
      "SopRegistry",
      "DEPARTMENTS",
      "DEPARTMENT_IDS",
      "VETO_HOLDERS",
      // parts
      "GoalIntake",
      "HumanResources",
      "SopEngine",
      "AgentStageExecutor",
      "BudgetManager",
      "ConflictResolver",
      "VetoDesk",
      "SignOff",
      "OrgCards",
      // pure helpers
      "routeGoal",
      "planTickets",
      "decomposeCharter",
      "buildTokenRequest",
      "intersectGrants",
      "intersectLayers",
      "signoffBundle",
      "parseStageReport",
      "SOP_STAGES",
      "MAX_FAILED_REVIEWS",
      "MOVE_LIMIT_BPS",
      "MONTHLY_NET_LIMIT_BPS",
      "usd",
      "usdDollars",
      "formatUsd",
    ];
    for (const name of need) expect((api as Record<string, unknown>)[name], name).toBeDefined();
  });

  it("lets a pack check a SOP definition with the exported schema", () => {
    expect(() => SopDefinition.parse({ id: "x" })).toThrow();
    expect(typeof SopDefinition.safeParse).toBe("function");
  });

  it("has every store and a registry that agree on the department list", () => {
    expect(api.DEPARTMENT_IDS).toHaveLength(13);
    expect(Object.keys(api.DEPARTMENTS).sort()).toEqual([...api.DEPARTMENT_IDS].sort());
    expect([...api.COLLECTION_NAMES].sort()).toEqual(
      expect.arrayContaining(["goals", "charters", "tickets", "employees", "teams", "budgets"]),
    );
  });
});

describe("dependencies", () => {
  const src = join(import.meta.dirname, "../src");
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts")) files.push(p);
    }
  };
  walk(src);

  it("imports no other package but the shared contracts, and no network or process APIs", () => {
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      for (const m of text.matchAll(/from\s+"(@hades\/[^"]+)"/g))
        expect(m[1], f).toBe("@hades/schemas");
      expect(text, f).not.toMatch(
        /from\s+"node:(net|http|https|dgram|child_process|worker_threads)"/,
      );
      expect(text, f).not.toMatch(/\bfetch\(/);
    }
  });

  it("never writes money as a float", () => {
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      expect(text, f).not.toMatch(/parseFloat|toFixed\(/);
    }
  });
});
