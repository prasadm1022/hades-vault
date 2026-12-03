import { ActionClass, type Grant } from "@hades/schemas";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  GrantError,
  hostMatches,
  intersectHosts,
  intersectRoots,
  intersectToolPatterns,
  narrow,
  normaliseRoot,
  pathAllowed,
  resolveGrant,
  toolMatches,
} from "../src/index";
import { hostPatternCovers, rootCovers } from "../src/grants";

const g = (
  tool: string,
  classes: Grant["classes"],
  constraints: Grant["constraints"] = {},
): Grant => ({
  tool,
  classes,
  constraints,
});

describe("tool patterns", () => {
  it("matches exact, prefix.* and *", () => {
    expect(toolMatches("fs.read", "fs.read")).toBe(true);
    expect(toolMatches("fs.read", "fs.write")).toBe(false);
    expect(toolMatches("git.*", "git.push")).toBe(true);
    expect(toolMatches("git.*", "git.remote.add")).toBe(true);
    expect(toolMatches("git.*", "git")).toBe(false);
    expect(toolMatches("git.*", "github.push")).toBe(false);
    expect(toolMatches("*", "anything.at.all")).toBe(true);
  });

  it("rejects malformed tool names and patterns", () => {
    expect(toolMatches("*", "")).toBe(false);
    expect(toolMatches("*", "a b")).toBe(false);
    expect(toolMatches("fs.*.read", "fs.x.read")).toBe(false);
    expect(toolMatches("f*", "fs")).toBe(false);
    expect(() => narrow([[g("f*", ["read"])]])).toThrow(GrantError);
    expect(() => narrow([[g("fs.**", ["read"])]])).toThrow(GrantError);
    expect(() => narrow([[g("", ["read"])]])).toThrow();
  });

  it("intersects patterns", () => {
    expect(intersectToolPatterns("*", "fs.read")).toBe("fs.read");
    expect(intersectToolPatterns("fs.*", "fs.read")).toBe("fs.read");
    expect(intersectToolPatterns("fs.*", "git.status")).toBeUndefined();
    expect(intersectToolPatterns("fs.*", "fs.x.*")).toBe("fs.x.*");
    expect(intersectToolPatterns("fs.x.*", "fs.*")).toBe("fs.x.*");
    expect(intersectToolPatterns("fs.*", "fsx.*")).toBeUndefined();
    expect(intersectToolPatterns("*", "*")).toBe("*");
  });
});

describe("roots", () => {
  it("normalises and refuses traversal", () => {
    expect(normaliseRoot("/a//b/./c/")).toBe("/a/b/c");
    expect(normaliseRoot("C:\\Work\\x")).toBe("C:/Work/x");
    expect(() => normaliseRoot("/a/../b")).toThrow(GrantError);
    expect(() => normaliseRoot("relative/path")).toThrow(GrantError);
    expect(() => normaliseRoot("/a\0b")).toThrow(GrantError);
    expect(() => normaliseRoot("")).toThrow(GrantError);
  });

  it("covers on segment boundaries only", () => {
    expect(rootCovers("/a", "/a/b")).toBe(true);
    expect(rootCovers("/a", "/a")).toBe(true);
    expect(rootCovers("/a", "/ab")).toBe(false);
    expect(rootCovers("/", "/anything")).toBe(true);
    expect(pathAllowed(["/work"], "/work/../etc/passwd")).toBe(false);
    expect(pathAllowed(["/work"], "/work/src/x.ts")).toBe(true);
    expect(pathAllowed(["/work"], "/workshop")).toBe(false);
    expect(pathAllowed(undefined, "/anything")).toBe(true);
    expect(pathAllowed([], "/work")).toBe(false);
  });

  it("intersection keeps the narrowest and can be empty", () => {
    expect(intersectRoots(["/a"], ["/a/b"])).toEqual(["/a/b"]);
    expect(intersectRoots(["/a/b"], ["/a"])).toEqual(["/a/b"]);
    expect(intersectRoots(["/a"], ["/b"])).toEqual([]);
    expect(intersectRoots(["/a", "/c"], ["/a/x", "/c/y", "/d"]).sort()).toEqual(["/a/x", "/c/y"]);
  });
});

describe("hosts", () => {
  it("matches exact and *.suffix, not the apex", () => {
    expect(hostMatches("api.example.com", "API.example.com.")).toBe(true);
    expect(hostMatches("*.example.com", "a.b.example.com")).toBe(true);
    expect(hostMatches("*.example.com", "example.com")).toBe(false);
    expect(hostMatches("*.example.com", "evilexample.com")).toBe(false);
    expect(hostMatches("*", "example.com")).toBe(false);
  });

  it("intersects", () => {
    expect(intersectHosts(["*.example.com"], ["api.example.com"])).toEqual(["api.example.com"]);
    expect(intersectHosts(["*.example.com"], ["*.api.example.com"])).toEqual(["*.api.example.com"]);
    expect(intersectHosts(["a.com"], ["b.com"])).toEqual([]);
    expect(intersectHosts(["*.a.com"], ["*.b.com"])).toEqual([]);
    expect(hostPatternCovers("*.a.com", "x.a.com")).toBe(true);
    expect(hostPatternCovers("x.a.com", "*.a.com")).toBe(false);
  });
});

describe("narrow", () => {
  it("is the intersection of layers", () => {
    const out = narrow([
      [g("fs.*", ["read", "write-local"], { roots: ["/work"] }), g("git", ["read"])],
      [g("*", ["read"]), g("fs.write", ["write-local"], { roots: ["/work/sub"] })],
    ]);
    expect(resolveGrant(out, "fs.read", "read")?.constraints.roots).toEqual(["/work"]);
    expect(resolveGrant(out, "fs.write", "write-local")?.constraints.roots).toEqual(["/work/sub"]);
    expect(resolveGrant(out, "fs.write", "write-external")).toBeUndefined();
    expect(resolveGrant(out, "fs.write", "read")).toBeDefined(); // fs.* read was granted by both layers
    expect(resolveGrant(out, "git", "read")).toBeDefined();
    expect(resolveGrant(out, "git", "write-external")).toBeUndefined();
  });

  it("disjoint layers yield no grant", () => {
    expect(narrow([[g("fs.read", ["read"])], [g("fs.write", ["write-local"])]])).toEqual([]);
    expect(narrow([[g("fs.read", ["read"])], [g("fs.read", ["write-local"])]])).toEqual([]);
    expect(narrow([[g("fs.read", ["read"])], []])).toEqual([]);
  });

  it("takes the smaller call cap and the narrower hosts", () => {
    const out = narrow([
      [g("net.fetch", ["read"], { maxCallsPerRun: 10, hosts: ["*.example.com"] })],
      [g("net.fetch", ["read"], { maxCallsPerRun: 3, hosts: ["api.example.com", "x.org"] })],
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.constraints).toEqual({ maxCallsPerRun: 3, hosts: ["api.example.com"] });
  });

  it("a constraint present in only one layer is kept, not dropped", () => {
    const out = narrow([[g("fs.read", ["read"])], [g("fs.read", ["read"], { roots: ["/w"] })]]);
    expect(out[0]?.constraints.roots).toEqual(["/w"]);
  });

  it("refuses zero layers and invalid constraint values", () => {
    expect(() => narrow([])).toThrow(GrantError);
    expect(() => narrow([[g("fs.read", ["read"], { roots: ["/a/../b"] })]])).toThrow(GrantError);
    expect(() => narrow([[g("fs.read", ["read"], { hosts: ["*"] })]])).toThrow(GrantError);
    expect(() => narrow([[g("fs.read", ["read"], { hosts: ["bad host"] })]])).toThrow(GrantError);
  });

  it("an empty roots list stays empty: nothing is allowed", () => {
    const out = narrow([
      [g("fs.read", ["read"], { roots: ["/a"] })],
      [g("fs.read", ["read"], { roots: ["/b"] })],
    ]);
    const eff = resolveGrant(out, "fs.read", "read");
    expect(eff?.constraints.roots).toEqual([]);
    expect(pathAllowed(eff?.constraints.roots, "/a/x")).toBe(false);
  });
});

// ---------------------------------------------------------------- properties

const TOOLS = [
  "*",
  "fs.*",
  "fs.read",
  "fs.write",
  "git.*",
  "git.push",
  "git",
  "net.fetch",
  "exec.run",
  "gh",
];
const PROBES = [
  "fs.read",
  "fs.write",
  "fs.x.y",
  "git.push",
  "git.status",
  "git",
  "net.fetch",
  "exec.run",
  "gh",
  "other.tool",
];
const ROOTS = ["/a", "/a/b", "/a/b/c", "/c", "/ab", "/"];
const HOSTS = ["api.x.com", "*.x.com", "y.org", "*.org", "a.b.x.com", "*.b.x.com"];

const grantArb: fc.Arbitrary<Grant> = fc.record({
  tool: fc.constantFrom(...TOOLS),
  classes: fc.subarray([...ActionClass.options], { minLength: 1 }),
  constraints: fc.record(
    {
      roots: fc.subarray(ROOTS),
      hosts: fc.subarray(HOSTS),
      maxCallsPerRun: fc.integer({ min: 1, max: 6 }),
    },
    { requiredKeys: [] },
  ),
});
const layersArb = fc.array(fc.array(grantArb, { maxLength: 4 }), { minLength: 1, maxLength: 4 });

describe("narrow properties", () => {
  it("anything the result allows, every layer allows", () => {
    fc.assert(
      fc.property(layersArb, (layers) => {
        const out = narrow(layers);
        for (const tool of PROBES) {
          for (const cls of ActionClass.options) {
            if (resolveGrant(out, tool, cls)) {
              for (const layer of layers) expect(resolveGrant(layer, tool, cls)).toBeDefined();
            }
          }
        }
      }),
      { numRuns: 400 },
    );
  });

  it("every narrowed grant sits inside one single grant of every layer, never a mix (F8)", () => {
    // The old property compared merged constraints: roots from one grant with the cap of another
    // looked "within" the layers while neither grant allowed the pairing.
    const within = (a: Grant["constraints"], b: Grant["constraints"]): boolean => {
      if (b.roots !== undefined) {
        if (a.roots === undefined) return false;
        const outer = b.roots.map(normaliseRoot);
        if (!a.roots.every((r) => outer.some((o) => rootCovers(o, normaliseRoot(r))))) return false;
      }
      if (b.hosts !== undefined) {
        if (a.hosts === undefined) return false;
        const outer = b.hosts;
        if (!a.hosts.every((h) => outer.some((o) => hostPatternCovers(o, h)))) return false;
      }
      if (b.maxCallsPerRun !== undefined) {
        if (a.maxCallsPerRun === undefined || a.maxCallsPerRun > b.maxCallsPerRun) return false;
      }
      return true;
    };
    fc.assert(
      fc.property(layersArb, (layers) => {
        const out = narrow(layers);
        for (const tool of PROBES) {
          for (const cls of ActionClass.options) {
            const eff = resolveGrant(out, tool, cls);
            if (!eff) continue;
            for (const g of eff.candidates) {
              for (const layer of layers) {
                const ok = layer.some(
                  (lg) =>
                    lg.classes.includes(cls) &&
                    toolMatches(lg.tool, tool) &&
                    within(g.constraints, lg.constraints),
                );
                expect(ok).toBe(true);
              }
            }
          }
        }
      }),
      { numRuns: 400 },
    );
  });

  it("judges each matching grant on its own: /a with cap 1 and /b with cap 100 are not /a with cap 100 (F8)", () => {
    const grants = [
      g("fs.write", ["write-local"], { roots: ["/a"], maxCallsPerRun: 1 }),
      g("fs.write", ["write-local"], { roots: ["/b"], maxCallsPerRun: 100 }),
    ];
    const none = resolveGrant(grants, "fs.write", "write-local");
    expect(none?.candidates).toHaveLength(2);
    // Without a target the first grant's constraints are returned alone: no union of roots, no max cap.
    expect(none?.constraints).toEqual({ roots: ["/a"], maxCallsPerRun: 1 });
    const inA = resolveGrant(grants, "fs.write", "write-local", { paths: ["/a/x"] });
    expect(inA?.candidates).toEqual([grants[0]]);
    expect(inA?.constraints).toEqual({ roots: ["/a"], maxCallsPerRun: 1 });
    const inB = resolveGrant(grants, "fs.write", "write-local", { paths: ["/b/deep/x"] });
    expect(inB?.constraints).toEqual({ roots: ["/b"], maxCallsPerRun: 100 });
    expect(resolveGrant(grants, "fs.write", "write-local", { paths: ["/c/x"] })).toBeUndefined();
    expect(resolveGrant(grants, "fs.write", "write-local", { paths: ["/ab/x"] })).toBeUndefined();
    expect(
      resolveGrant(grants, "fs.write", "write-local", { paths: ["/a/../b/x"] }),
    ).toBeUndefined();
    // A relative path is read from the first root of the grant being tried, as the tools do.
    expect(
      resolveGrant(grants, "fs.write", "write-local", { paths: ["x"] })?.candidates,
    ).toHaveLength(2);
    expect(resolveGrant(grants, "fs.write", "write-local", { paths: ["../x"] })).toBeUndefined();
  });

  it("holds hosts to one grant too, and a call that needs hosts named is refused without them", () => {
    const grants = [
      g("net.fetch", ["read"], { hosts: ["api.example.com"], maxCallsPerRun: 1 }),
      g("net.fetch", ["read"], { hosts: ["*.example.org"], maxCallsPerRun: 100 }),
      g("net.fetch", ["read"]),
    ];
    const a = resolveGrant(grants, "net.fetch", "read", { hosts: ["api.example.com"] });
    expect(a?.candidates.map((x) => x.constraints.maxCallsPerRun)).toEqual([1, undefined]);
    const o = resolveGrant(grants, "net.fetch", "read", { hosts: ["x.example.org"] });
    expect(o?.candidates.map((x) => x.constraints.maxCallsPerRun)).toEqual([100, undefined]);
    const named = resolveGrant(grants, "net.fetch", "read", {
      hosts: ["x.example.org"],
      requireHosts: true,
    });
    expect(named?.candidates.map((x) => x.constraints.maxCallsPerRun)).toEqual([100]);
    expect(
      resolveGrant([grants[2] as Grant], "net.fetch", "read", {
        hosts: ["h.io"],
        requireHosts: true,
      }),
    ).toBeUndefined();
  });

  it("adding a layer never widens the result", () => {
    fc.assert(
      fc.property(layersArb, fc.array(grantArb, { maxLength: 4 }), (layers, extra) => {
        const before = narrow(layers);
        const after = narrow([...layers, extra]);
        for (const tool of PROBES) {
          for (const cls of ActionClass.options) {
            if (resolveGrant(after, tool, cls))
              expect(resolveGrant(before, tool, cls)).toBeDefined();
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  it("layer order does not change what is allowed", () => {
    fc.assert(
      fc.property(layersArb, (layers) => {
        const a = narrow(layers);
        const b = narrow([...layers].reverse());
        for (const tool of PROBES) {
          for (const cls of ActionClass.options) {
            expect(!!resolveGrant(a, tool, cls)).toBe(!!resolveGrant(b, tool, cls));
          }
        }
      }),
      { numRuns: 300 },
    );
  });
});
