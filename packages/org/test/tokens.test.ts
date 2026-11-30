/**
 * HV-056: the run token builder. Permissions only narrow: whatever a skill asks for, whatever the
 * team pools, whatever learning records, the effective grant is the intersection of every layer.
 */
import fc from "fast-check";
import {
  RESERVED_CLASSES,
  type ActionClass,
  type Employee,
  type Grant,
  type Team,
} from "@hades/schemas";
import { describe, expect, it } from "vitest";
import { DEPARTMENTS } from "../src/departments";
import { OrgError } from "../src/errors";
import {
  hostCovers,
  intersectGrants,
  intersectLayers,
  rootCovers,
  toolCovers,
} from "../src/grants";
import { defaultNeeds } from "../src/hr";
import {
  DEFAULT_TOKEN_TTL_SECONDS,
  MAX_TOKEN_TTL_SECONDS,
  buildTokenRequest,
  type BuildTokenInput,
} from "../src/tokens";
import { makeWorld } from "./world";

const SW = "software-development" as const;
const ALL: ActionClass[] = [
  "read",
  "write-local",
  "write-external",
  "money",
  "trading",
  "credential",
  "cloud-resource",
  "publish",
  "irreversible",
];
const grant = (
  tool: string,
  classes: ActionClass[],
  constraints: Grant["constraints"] = {},
): Grant => ({
  tool,
  classes,
  constraints,
});

/** Is every grant in `inner` no wider than some grant in `outer`? The shape of "only narrows". */
function covered(inner: Grant, outer: Grant): boolean {
  if (!toolCovers(outer.tool, inner.tool)) return false;
  if (!inner.classes.every((c) => outer.classes.includes(c))) return false;
  const ic = inner.constraints ?? {};
  const oc = outer.constraints ?? {};
  if (oc.roots && !(ic.roots && ic.roots.every((r) => oc.roots!.some((o) => rootCovers(o, r)))))
    return false;
  if (oc.hosts && !(ic.hosts && ic.hosts.every((h) => oc.hosts!.some((o) => hostCovers(o, h)))))
    return false;
  if (
    oc.maxCallsPerRun !== undefined &&
    (ic.maxCallsPerRun === undefined || ic.maxCallsPerRun > oc.maxCallsPerRun)
  )
    return false;
  return true;
}
const within = (inner: readonly Grant[], outer: readonly Grant[]): boolean =>
  inner.every((i) => outer.some((o) => covered(i, o)));
const classesIn = (layer: readonly Grant[]): Set<ActionClass> =>
  new Set(layer.flatMap((g) => g.classes));

const NOW = "2026-06-01T09:00:00.000Z";
const employee = (id: string, hands: Grant[], over: Partial<Employee> = {}): Employee => ({
  id,
  name: `Emp ${id}`,
  roleId: "implementer",
  department: SW,
  teamId: "team_1",
  brain: { tier: "teacher", strategyNotesVersion: 0, skills: [] },
  hands: { grants: hands },
  status: "active",
  failedReviews: 0,
  hiredAt: NOW,
  ...over,
});
const team = (memberIds: string[], over: Partial<Team> = {}): Team => ({
  id: "team_1",
  department: SW,
  name: "Team",
  leadId: memberIds[0] ?? "e1",
  memberIds,
  status: "active",
  createdAt: NOW,
  ...over,
});
const ticket = (actionClasses: ActionClass[] = []) => ({
  id: "tk_1",
  department: SW,
  actionClasses,
});

function input(over: Partial<BuildTokenInput> = {}): BuildTokenInput {
  const e = employee("e1", [
    grant("fs.*", ["read", "write-local"]),
    grant("git.*", ["read", "write-local"]),
  ]);
  return {
    runId: "run_1",
    employee: e,
    team: team(["e1"]),
    teamMembers: [e],
    ticket: ticket(),
    department: SW,
    taint: { tainted: false, sources: [] },
    ...over,
  };
}

describe("layers", () => {
  it("lists employee, team, ticket and department ceiling, with the skill layer second when there is one", () => {
    const plain = buildTokenRequest(input());
    expect(plain.layers).toHaveLength(4);
    const withSkill = buildTokenRequest(input({ skillLayer: [grant("fs.read", ["read"])] }));
    expect(withSkill.layers).toHaveLength(5);
    expect(withSkill.layers[1]).toEqual([grant("fs.read", ["read"])]);
    // The last layer is the department ceiling itself, whatever anyone asked for.
    expect(plain.layers.at(-1)).toEqual(DEPARTMENTS[SW].ceiling);
    expect(plain).toMatchObject({ runId: "run_1", employeeId: "e1", ticketId: "tk_1" });
  });

  it("narrows the employee and the team against the ceiling before sending them", () => {
    const greedy = employee("e1", [grant("*", ALL), grant("fs.read", ["read"])]);
    const req = buildTokenRequest(input({ employee: greedy, teamMembers: [greedy] }));
    const ceiling = DEPARTMENTS[SW].ceiling;
    // Employee and team layers are narrowed against the ceiling; the ticket layer is a class limit
    // for any tool, which only means something once intersected with the others.
    for (const layer of [req.layers[0] ?? [], req.layers[1] ?? []])
      expect(within(layer, ceiling), JSON.stringify(layer)).toBe(true);
    expect(classesIn(req.layers[0] ?? []).has("money")).toBe(false);
    expect(within(intersectLayers(req.layers), ceiling)).toBe(true);
  });

  it("pools the team's hands for the team layer, from active members only", () => {
    const a = employee("e1", [grant("fs.read", ["read"])]);
    const b = employee("e2", [grant("git.*", ["read"])]);
    const gone = employee("e3", [grant("exec.*", ["read", "write-local"])], { status: "retired" });
    const outsider = employee("e4", [grant("deploy.*", ["read"])]);
    const req = buildTokenRequest(
      input({
        employee: a,
        team: team(["e1", "e2", "e3"]),
        teamMembers: [a, b, gone, outsider],
      }),
    );
    const tools = (req.layers[1] ?? []).map((g) => g.tool);
    expect(tools).toContain("fs.read");
    expect(tools).toContain("git.*");
    expect(tools).not.toContain("exec.*"); // retired
    expect(tools).not.toContain("deploy.*"); // not on the team
  });

  it("limits the ticket layer to read, local writes and what the work was planned to need", () => {
    const req = buildTokenRequest(input({ ticket: ticket(["write-external"]) }));
    const ticketLayer = req.layers[2] ?? [];
    expect(ticketLayer).toEqual([
      { tool: "*", classes: ["read", "write-external", "write-local"], constraints: {} },
    ]);
    // So a ticket planned only for local work cannot use an external write even if hands allow it.
    const e = employee("e1", [grant("github.pr.draft", ["read", "write-external"])]);
    const local = buildTokenRequest(input({ employee: e, teamMembers: [e], ticket: ticket() }));
    expect(classesIn(intersectLayers(local.layers)).has("write-external")).toBe(false);
    const planned = buildTokenRequest(
      input({ employee: e, teamMembers: [e], ticket: ticket(["write-external"]) }),
    );
    expect(classesIn(intersectLayers(planned.layers)).has("write-external")).toBe(true);
  });
});

describe("a skill can never add a permission its employee lacks", () => {
  it("cuts a skill's request to what the employee already has", () => {
    const e = employee("e1", [grant("fs.read", ["read"])]);
    const req = buildTokenRequest(
      input({
        employee: e,
        teamMembers: [e],
        skillLayer: [
          grant("fs.*", ["read", "write-local"]),
          grant("git.push", ["write-external"]),
          grant("*", ["money", "credential"]),
          grant("deploy.prod", ["cloud-resource"]),
        ],
      }),
    );
    expect(req.layers[1]).toEqual([grant("fs.read", ["read"])]);
    expect(intersectLayers(req.layers)).toEqual([grant("fs.read", ["read"])]);
  });

  it("gives a skill nothing when it asks for nothing the employee holds, and still builds the token", () => {
    const e = employee("e1", [grant("fs.read", ["read"])]);
    const req = buildTokenRequest(
      input({ employee: e, teamMembers: [e], skillLayer: [grant("net.fetch", ["read"])] }),
    );
    expect(req.layers[1]).toEqual([]);
    expect(intersectLayers(req.layers)).toEqual([]);
  });

  it("holds for any employee, skill, team and ticket (property)", () => {
    const tool = fc.constantFrom(
      "*",
      "fs.*",
      "fs.read",
      "git.*",
      "git.push",
      "net.fetch",
      "exec.*",
      "deploy.*",
      "deploy.prod",
      "docs.*",
    );
    const roots = fc.option(
      fc.subarray(["/w", "/w/a", "/other", "/"], { minLength: 0, maxLength: 3 }),
      { nil: undefined },
    );
    const hosts = fc.option(
      fc.subarray(["a.com", "*.a.com", "b.com", "x.a.com"], { minLength: 0, maxLength: 3 }),
      { nil: undefined },
    );
    const grantArb: fc.Arbitrary<Grant> = fc
      .record({
        tool,
        classes: fc.subarray(ALL, { minLength: 1 }),
        roots,
        hosts,
        max: fc.option(fc.integer({ min: 1, max: 9 }), { nil: undefined }),
      })
      .map(({ tool, classes, roots, hosts, max }) => ({
        tool,
        classes,
        constraints: {
          ...(roots ? { roots } : {}),
          ...(hosts ? { hosts } : {}),
          ...(max ? { maxCallsPerRun: max } : {}),
        },
      }));
    const grants = fc.array(grantArb, { maxLength: 4 });
    fc.assert(
      fc.property(
        grants,
        grants,
        grants,
        fc.subarray(ALL),
        fc.boolean(),
        (hands, skill, mate, planned, tainted) => {
          const e = employee("e1", hands);
          const m = employee("e2", mate);
          const req = buildTokenRequest(
            input({
              employee: e,
              team: team(["e1", "e2"]),
              teamMembers: [e, m],
              skillLayer: skill,
              ticket: ticket(planned),
              taint: { tainted, sources: tainted ? ["web"] : [] },
            }),
          );
          const effective = intersectLayers(req.layers);
          // Never wider than any layer, the employee's own hands, or the department ceiling.
          for (const layer of req.layers) expect(within(effective, layer)).toBe(true);
          expect(within(effective, e.hands.grants)).toBe(true);
          expect(within(effective, DEPARTMENTS[SW].ceiling)).toBe(true);
          // Nothing the skill asked for beyond the employee's hands survives.
          if (req.layers.length === 5)
            expect(within(req.layers[1] ?? [], e.hands.grants)).toBe(true);
          // A tainted run holds no reserved class anywhere.
          if (tainted)
            for (const layer of req.layers)
              for (const c of RESERVED_CLASSES) expect(classesIn(layer).has(c)).toBe(false);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("intersection only narrows", () => {
  it("never returns a grant wider than either input, and does not depend on the order (property)", () => {
    const g = fc
      .record({
        tool: fc.constantFrom("*", "fs.*", "fs.read", "git.*", "git.push"),
        classes: fc.subarray(ALL, { minLength: 1 }),
        roots: fc.option(fc.subarray(["/w", "/w/a", "/o"], { minLength: 1 }), { nil: undefined }),
        hosts: fc.option(fc.subarray(["a.com", "*.a.com", "b.com"], { minLength: 1 }), {
          nil: undefined,
        }),
        max: fc.option(fc.integer({ min: 1, max: 5 }), { nil: undefined }),
      })
      .map(({ tool, classes, roots, hosts, max }): Grant => ({
        tool,
        classes,
        constraints: {
          ...(roots ? { roots } : {}),
          ...(hosts ? { hosts } : {}),
          ...(max ? { maxCallsPerRun: max } : {}),
        },
      }));
    fc.assert(
      fc.property(fc.array(g, { maxLength: 4 }), fc.array(g, { maxLength: 4 }), (a, b) => {
        const ab = intersectGrants(a, b);
        expect(within(ab, a)).toBe(true);
        expect(within(ab, b)).toBe(true);
        expect(ab).toEqual(intersectGrants(b, a));
      }),
      { numRuns: 300 },
    );
  });

  it("combines constraints to the narrower side and drops a pair that cannot overlap", () => {
    const a = [grant("fs.*", ["read", "write-local"], { roots: ["/w"], maxCallsPerRun: 10 })];
    const b = [grant("fs.read", ["read"], { roots: ["/w/sub", "/other"], maxCallsPerRun: 4 })];
    expect(intersectGrants(a, b)).toEqual([
      grant("fs.read", ["read"], { roots: ["/w/sub"], maxCallsPerRun: 4 }),
    ]);
    expect(
      intersectGrants(
        [grant("fs.read", ["read"], { roots: ["/a"] })],
        [grant("fs.read", ["read"], { roots: ["/b"] })],
      ),
    ).toEqual([]);
    expect(intersectGrants([grant("fs.read", ["read"])], [grant("git.log", ["read"])])).toEqual([]);
    expect(
      intersectGrants([grant("fs.read", ["read"])], [grant("fs.read", ["write-local"])]),
    ).toEqual([]);
    // A path that merely shares a prefix is not inside the root.
    expect(rootCovers("/work/proj", "/work/project")).toBe(false);
    expect(rootCovers("/work/proj", "/work/proj/src")).toBe(true);
    expect(hostCovers("*.example.com", "evilexample.com")).toBe(false);
    expect(hostCovers("*.example.com", "a.example.com")).toBe(true);
    expect(toolCovers("git.*", "git")).toBe(false);
    expect(toolCovers("git.*", "git.push")).toBe(true);
  });
});

describe("a tainted run holds no reserved class", () => {
  const hands = [
    grant("deploy.*", ["read", "cloud-resource"]),
    grant("fs.read", ["read"]),
    grant("deploy.staging", ["cloud-resource"]),
  ];

  it("strips reserved classes from every layer, and drops grants that were only reserved", () => {
    const e = employee("e1", hands);
    const clean = buildTokenRequest(
      input({
        employee: e,
        teamMembers: [e],
        skillLayer: hands,
        ticket: ticket(["cloud-resource"]),
      }),
    );
    expect(clean.layers.every((l) => classesIn(l).has("cloud-resource"))).toBe(true);
    const dirty = buildTokenRequest(
      input({
        employee: e,
        teamMembers: [e],
        skillLayer: hands,
        ticket: ticket(["cloud-resource"]),
        taint: { tainted: true, sources: ["web:evil.example"] },
      }),
    );
    for (const layer of dirty.layers)
      for (const c of RESERVED_CLASSES)
        expect(classesIn(layer).has(c), `${c} in ${JSON.stringify(layer)}`).toBe(false);
    expect(dirty.layers[0]).toEqual(
      [grant("deploy.*", ["read"]), grant("fs.read", ["read"])].sort((x, y) =>
        JSON.stringify(x) < JSON.stringify(y) ? -1 : 1,
      ),
    );
    // Nothing is left of the grant that held only a reserved class.
    expect(JSON.stringify(dirty.layers)).not.toContain("deploy.staging");
  });

  it("passes the goal's taint through unchanged, as a copy, and never clears it", () => {
    const taint = { tainted: true, sources: ["coding-agent", "web:x.example"] };
    const req = buildTokenRequest(input({ taint }));
    expect(req.taint).toEqual(taint);
    taint.sources.push("later");
    expect(req.taint.sources).toEqual(["coding-agent", "web:x.example"]);
    expect(buildTokenRequest(input()).taint).toEqual({ tainted: false, sources: [] });
  });
});

describe("who may run", () => {
  const fails = (i: BuildTokenInput, code: string) => {
    try {
      buildTokenRequest(i);
    } catch (e) {
      expect(e).toBeInstanceOf(OrgError);
      expect((e as OrgError).code).toBe(code);
      return;
    }
    throw new Error("expected buildTokenRequest to refuse");
  };

  it("refuses a retired employee", () => {
    const e = employee("e1", [], { status: "retired" });
    fails(input({ employee: e, teamMembers: [e] }), "employee-inactive");
  });

  it("refuses an employee, ticket and department that do not agree", () => {
    const other = employee("e1", [], { department: "hr" });
    fails(input({ employee: other, teamMembers: [other] }), "invalid-input");
    fails(input({ ticket: { ...ticket(), department: "hr" } }), "invalid-input");
    fails(input({ department: "hr" }), "invalid-input");
  });

  it("refuses an employee who is not on an active team of that department", () => {
    fails(input({ team: team(["someone-else"]) }), "not-team-member");
    fails(input({ team: team(["e1"], { status: "dissolved" }) }), "not-team-member");
    fails(input({ team: team(["e1"], { department: "hr" }) }), "not-team-member");
  });

  it("probation is not a bar: a probationary employee runs with the same hands", () => {
    const e = employee("e1", [grant("fs.read", ["read"])], { status: "probation" });
    expect(() => buildTokenRequest(input({ employee: e, teamMembers: [e] }))).not.toThrow();
  });
});

describe("expiry and budget", () => {
  it("defaults to 15 minutes, and clamps to 30 seconds and one hour", () => {
    expect(DEFAULT_TOKEN_TTL_SECONDS).toBe(900);
    expect(MAX_TOKEN_TTL_SECONDS).toBe(3600);
    const ttl = (s: number | undefined) =>
      buildTokenRequest(input(s === undefined ? {} : { ttlSeconds: s })).ttlSeconds;
    expect(ttl(undefined)).toBe(900);
    expect(ttl(5)).toBe(30);
    expect(ttl(-100)).toBe(30);
    expect(ttl(99_999)).toBe(3600);
    expect(ttl(120.9)).toBe(120);
  });

  it("falls back to the default for a ttl that is not a finite number", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])
      expect(buildTokenRequest(input({ ttlSeconds: bad })).ttlSeconds, String(bad)).toBe(900);
  });

  it("passes the run budget through", () => {
    const budget = { maxTurns: 5, maxToolCalls: 20, maxCostUsdMicros: 5_000_000 };
    expect(buildTokenRequest(input({ budget })).budget).toEqual(budget);
    expect(buildTokenRequest(input()).budget).toBeUndefined();
  });
});

describe("learning never widens hands", () => {
  it("is not an input: a graduated, retrained employee gets exactly the same layers", async () => {
    const w = makeWorld();
    const { members, team: t } = await w.org.hr.formTeam({
      department: SW,
      needs: defaultNeeds(SW),
    });
    const e = members.find((m) => m.roleId === "implementer")!;
    const base = buildTokenRequest(input({ employee: e, team: t, teamMembers: members }));

    // Graduation to the top level for every task type, and a better brain.
    for (const taskType of ["software-development.lint-fix", "software-development.refactor"])
      w.store.levels.put({
        id: `${e.id}:${taskType}`,
        employeeId: e.id,
        taskType,
        level: "G3",
        updatedAt: NOW,
      });
    const trained = w.store.employees.put({
      ...e,
      brain: {
        ...e.brain,
        tier: "own",
        strategyNotesVersion: 42,
        skills: ["lint-fixer", "everything"],
      },
    });
    const after = buildTokenRequest(input({ employee: trained, team: t, teamMembers: members }));
    expect(after.layers).toEqual(base.layers);
    expect(w.org.hr.levelOf(e.id, "software-development.lint-fix")).toBe("G3");
  });

  it("stays within the ceiling for every built-in role, so no role template can out-grow its department", async () => {
    const w = makeWorld();
    const { members, team: t } = await w.org.hr.formTeam({
      department: SW,
      needs: defaultNeeds(SW),
    });
    for (const e of members) {
      const req = buildTokenRequest(input({ employee: e, team: t, teamMembers: members }));
      expect(within(intersectLayers(req.layers), DEPARTMENTS[SW].ceiling), e.roleId).toBe(true);
      expect(within(intersectLayers(req.layers), e.hands.grants), e.roleId).toBe(true);
    }
  });
});
