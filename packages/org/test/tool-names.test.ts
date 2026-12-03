import { createBuiltinTools, DRAFT_PR_TOOL } from "@hades/runtime";
import { loadAllPacks } from "@hades/packs";
import { defaultCatalog, toolMatches } from "@hades/vaultd";
import { describe, expect, it } from "vitest";
import { BUILTIN_ROLES } from "../src/roles";
import { DEPARTMENTS } from "../src/departments";

/**
 * F7 (internal review): `git.*` does not match a tool named `git`, and `github.pr.draft` is not
 * the catalog's `git.draft_pr`, so the software department could use neither git nor draft PRs.
 * Permissions fail closed, so nothing leaked; the work simply could not be done. This test keeps
 * every tool name a department ceiling, a role or a pack names tied to what vaultd's catalog and
 * the runtime's registered tools really are.
 *
 * Some families are promised and not built yet (documents, the org's own tools, ledger, ...).
 * They are listed below by family so a typo in a built family, such as `git.status` for the tool
 * `git`, cannot hide among them. A family leaves the list when something implements it.
 */

const catalog = defaultCatalog();
const runtimeTools = createBuiltinTools({ git: {}, gh: {}, netFetch: true }).map(
  (t) => t.spec.name,
);
const KNOWN = new Set([...catalog.names(), ...runtimeTools, DRAFT_PR_TOOL]);

/** First segments of tool names that nothing in the repository implements yet. */
const PLANNED_FAMILIES = new Set([
  "docs", // document tools
  "org", // the company's own tools (proposals, tickets)
  "infra", // cloud infrastructure
  "scan", // security scanners
  "ledger", // double-entry ledger tools
  "payments", // drafting payments
  "audit", // audit checks
  "exec", // `exec.run` exists; `exec.test` and the like are named by roles
  "data", // data access
  "email", // drafts (sending is `mail-send.messages.send`)
  "publish", // publishing tools
  "paper", // paper trading
  "market", // market data
  "crm", // customer records
  "calendar", // connector operations beyond the catalog's three
  "mail-read",
  "mail-send",
  "deploy",
  "research",
  "web",
  "compliance",
  "legal",
  "treasury",
  "hr",
  "ops",
  "qa",
  "memory",
]);
// Built families (`git`, `fs`, `net`, `gh`): any name in them must match a real tool.

function problem(pattern: string): string | undefined {
  const names = [...KNOWN];
  if (names.some((n) => toolMatches(pattern, n))) return undefined;
  const family = pattern.split(".")[0] as string;
  if (
    pattern === "git" ||
    family === "git" ||
    family === "fs" ||
    family === "net" ||
    family === "gh"
  )
    return `${pattern} matches no tool vaultd's catalog or the runtime registers`;
  if (PLANNED_FAMILIES.has(family)) return undefined;
  return `${pattern} is in no known family`;
}

const roleGrants = BUILTIN_ROLES.flatMap((r) =>
  r.template.defaultGrants.map((g) => ({ where: `role ${r.template.id}`, tool: g.tool })),
);
const ceilingGrants = Object.values(DEPARTMENTS).flatMap((d) =>
  d.ceiling.map((g) => ({ where: `ceiling of ${d.id}`, tool: g.tool })),
);

describe("tool names in ceilings, roles and packs", () => {
  it("the tools the runtime registers are all in vaultd's catalog", () => {
    for (const name of runtimeTools) expect(catalog.has(name), name).toBe(true);
    expect(runtimeTools).toContain("git");
    expect(DRAFT_PR_TOOL).toBe("git.draft_pr");
  });

  it("department ceilings and built-in roles name tools that exist, or families that are planned", () => {
    const bad = [...ceilingGrants, ...roleGrants].flatMap((g) => {
      const p = problem(g.tool);
      return p ? [`${g.where}: ${p}`] : [];
    });
    expect(bad).toEqual([]);
  });

  it("the software department can use git and open a draft PR, and nothing broader", () => {
    const sw = DEPARTMENTS["software-development"].ceiling;
    const allows = (tool: string, cls: string) =>
      sw.some((g) => toolMatches(g.tool, tool) && (g.classes as string[]).includes(cls));
    expect(allows("git", "read")).toBe(true);
    expect(allows("git", "write-local")).toBe(true);
    expect(allows("git.draft_pr", "write-external")).toBe(true);
    // No role pushes, merges, marks a PR ready or deploys to production from this ceiling.
    expect(allows("git", "write-external")).toBe(false);
    expect(allows("git.merge_pr", "irreversible")).toBe(false);
    expect(allows("git.mark_ready", "publish")).toBe(false);
    expect(allows("deploy.production", "cloud-resource")).toBe(true); // a card is still needed
    expect(sw.some((g) => g.tool === "git.*" || g.tool === "github.pr.draft")).toBe(false);
  });

  it("every pack's role grants and skill requirements name tools that exist, or families that are planned", async () => {
    const packs = await loadAllPacks();
    expect(packs.length).toBeGreaterThan(5);
    const bad: string[] = [];
    for (const pack of packs) {
      for (const r of pack.roles)
        for (const g of r.defaultGrants) {
          const p = problem(g.tool);
          if (p) bad.push(`${pack.manifest.id} role ${r.id}: ${p}`);
        }
      for (const s of pack.skills)
        for (const t of s.skill.manifest.requires.tools) {
          const p = problem(t);
          if (p) bad.push(`${pack.manifest.id} skill ${s.skill.manifest.name}: ${p}`);
        }
    }
    expect([...new Set(bad)]).toEqual([]);
  });
});
