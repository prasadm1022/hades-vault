import {
  CLEAN_TAINT,
  RESERVED_CLASSES,
  type ActionClass,
  type Employee,
  type Grant,
  type RoleTemplate,
  type Team,
} from "@hades/schemas";
import {
  DEPARTMENTS,
  buildTokenRequest,
  intersectGrants,
  intersectLayers,
  toolCovers,
} from "@hades/org";
import { grantLayer } from "@hades/skills";
import { beforeAll, describe, expect, it } from "vitest";
import { loadAllPacks, type LoadedPack } from "../src/index";

/**
 * What a run can actually reach is the intersection of five layers. These tests build the layers
 * for every shipped role the way org does at hire time and run time, add the skill layer, and
 * intersect them, then check what comes out: never more than the template, no reserved class on a
 * tainted run or a ticket that did not plan one, and nothing at all while a skill is quarantined.
 *
 * The skill layer is added here rather than passed to `buildTokenRequest`, and an empty host list is
 * dropped from tools that never touch the network, because org drops every grant that carries an
 * empty host list and `grantLayer` puts one on every tool of a skill without hosts (see the last
 * test). vaultd's own narrowing keeps such grants, so this is what it effectively does.
 */
let packs: LoadedPack[];
beforeAll(async () => {
  packs = await loadAllPacks();
});

const AT = "2026-06-01T09:00:00.000Z";

function employeeFor(role: RoleTemplate): Employee {
  return {
    id: `emp_${role.id}`,
    name: "Test",
    roleId: role.id,
    department: role.department,
    teamId: "team_1",
    brain: { tier: "teacher", strategyNotesVersion: 0, skills: [...role.defaultSkills] },
    hands: { grants: intersectGrants(role.defaultGrants, DEPARTMENTS[role.department].ceiling) },
    status: "probation",
    failedReviews: 0,
    hiredAt: AT,
  };
}

const NETWORK_TOOL = /^(net\.fetch|github\.)/;
const withoutIdleHosts = (g: Grant): Grant => {
  if (g.constraints?.hosts?.length !== 0 || NETWORK_TOOL.test(g.tool)) return g;
  const { hosts: _hosts, ...rest } = g.constraints;
  return { ...g, constraints: rest };
};

function effective(
  pack: LoadedPack,
  role: RoleTemplate,
  o: {
    tainted?: boolean;
    classes?: ActionClass[];
    level?: "team" | "quarantine";
    skills?: string[];
  },
): Grant[] {
  const emp = employeeFor(role);
  const team: Team = {
    id: "team_1",
    department: role.department,
    name: "t",
    leadId: emp.id,
    memberIds: [emp.id],
    status: "active",
    createdAt: AT,
  };
  const skills = pack.skills
    .filter((s) => (o.skills ?? role.defaultSkills).includes(s.skill.manifest.name))
    .map((s) => ({ level: o.level ?? "team", manifest: s.skill.manifest }));
  const req = buildTokenRequest({
    runId: "run_1",
    employee: emp,
    team,
    teamMembers: [emp],
    ticket: { id: "t_1", department: role.department, actionClasses: o.classes ?? [] },
    department: role.department,
    taint: o.tainted ? { tainted: true, sources: ["web:example.com"] } : CLEAN_TAINT,
  });
  return intersectLayers(
    skills.length > 0 ? [...req.layers, grantLayer(skills).map(withoutIdleHosts)] : req.layers,
  );
}

const reserved = (gs: readonly Grant[]) =>
  gs.filter((g) => g.classes.some((c) => RESERVED_CLASSES.includes(c)));
const everyClass = (role: RoleTemplate): ActionClass[] => [
  ...new Set(role.defaultGrants.flatMap((g) => g.classes)),
];

describe("what a shipped role can reach at run time", () => {
  it("is never more than its template, whatever the ticket plans", () => {
    for (const p of packs) {
      for (const role of p.roles) {
        const got = effective(p, role, { classes: everyClass(role) });
        expect(got.length, `${role.id} reaches something`).toBeGreaterThan(0);
        for (const g of got) {
          const covered = role.defaultGrants.some(
            (t) => toolCovers(t.tool, g.tool) && g.classes.every((c) => t.classes.includes(c)),
          );
          expect(covered, `${role.id} ${g.tool} [${g.classes}]`).toBe(true);
        }
      }
    }
  });

  it("holds no reserved class on a tainted run, or when the ticket did not plan one", () => {
    for (const p of packs) {
      for (const role of p.roles) {
        expect(
          reserved(effective(p, role, { tainted: true, classes: everyClass(role) })),
          `${role.id} tainted`,
        ).toEqual([]);
        expect(reserved(effective(p, role, { classes: [] })), `${role.id} unplanned`).toEqual([]);
      }
    }
  });

  it("is nothing at all while the role's skills are quarantined", () => {
    for (const p of packs) {
      for (const role of p.roles.filter((r) => r.defaultSkills.length > 0)) {
        expect(
          effective(p, role, { level: "quarantine", classes: everyClass(role) }),
          role.id,
        ).toEqual([]);
      }
    }
  });

  it("only reaches a cloud change when a clean run, a ticket that planned it and a skill that asks all agree", () => {
    const ops = packs.find((x) => x.manifest.id === "ops")!;
    const engineer = ops.roles[0]!;
    const cloud = (gs: Grant[]) =>
      gs
        .filter((g) => g.classes.includes("cloud-resource"))
        .map((g) => g.tool)
        .sort();
    const planned: ActionClass[] = ["read", "write-local", "cloud-resource"];
    // The release skill asks for it, so a clean run on a ticket that planned it can reach the deploy tool.
    expect(
      cloud(effective(ops, engineer, { classes: planned, skills: ["release-checklist"] })),
    ).toEqual(["infra.deploy"]);
    // The incident skill reaches the change tool instead; the read-only skills reach neither.
    expect(
      cloud(effective(ops, engineer, { classes: planned, skills: ["incident-triage"] })),
    ).toEqual(["infra.apply"]);
    for (const s of ["weekly-ops-review", "threshold-alerts", "cloud-hygiene-sweep"]) {
      expect(cloud(effective(ops, engineer, { classes: planned, skills: [s] })), s).toEqual([]);
    }
    expect(
      cloud(
        effective(ops, engineer, {
          classes: planned,
          skills: ["release-checklist"],
          tainted: true,
        }),
      ),
    ).toEqual([]);
    expect(
      cloud(
        effective(ops, engineer, {
          classes: ["read", "write-local"],
          skills: ["release-checklist"],
        }),
      ),
    ).toEqual([]);
  });

  // Found while writing these tests, and not a pack problem: org's conservative intersection drops
  // every grant whose host list is empty, and the skill layer puts `hosts: []` on every tool of a
  // skill that declares no hosts, so a skill with no network leaves the run with no tools at all.
  // vaultd's own narrowing keeps those grants. Remove `.fails` when org or skills is fixed.
  it.fails("a skill that declares no hosts reaches vaultd with its tools intact", () => {
    const [p] = packs;
    const role = p!.roles[0]!;
    const emp = employeeFor(role);
    const team: Team = {
      id: "team_1",
      department: role.department,
      name: "t",
      leadId: emp.id,
      memberIds: [emp.id],
      status: "active",
      createdAt: AT,
    };
    const skill = p!.skills.find((x) => x.skill.manifest.requires.hosts.length === 0)!;
    const req = buildTokenRequest({
      runId: "run_1",
      employee: emp,
      team,
      teamMembers: [emp],
      ticket: { id: "t_1", department: role.department, actionClasses: [] },
      department: role.department,
      skillLayer: grantLayer([{ level: "team", manifest: skill.skill.manifest }]),
      taint: CLEAN_TAINT,
    });
    // Layer 1 is the skill layer after org narrowed it against the employee.
    expect(req.layers[1]?.length).toBeGreaterThan(0);
  });
});
