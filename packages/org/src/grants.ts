import type { ActionClass, Grant } from "@hades/schemas";

/**
 * Conservative grant intersection used inside org (HR hands, skill layers). vaultd does the
 * authoritative intersection when it mints a token; this one exists so that what org stores and
 * sends is already narrow. Every rule here errs towards less: when two grants cannot be combined
 * exactly, the pair is dropped.
 */

/** Does tool pattern `pattern` ("*", "git.*", "git.push") cover tool pattern `tool`? */
export function toolCovers(pattern: string, tool: string): boolean {
  if (pattern === "*") return true;
  if (pattern === tool) return true;
  if (pattern.endsWith(".*")) {
    const prefix = pattern.slice(0, -1); // "git."
    return tool.startsWith(prefix) && tool.length > prefix.length;
  }
  return false;
}

const narrowerTool = (a: string, b: string): string | undefined => {
  if (toolCovers(a, b)) return b;
  if (toolCovers(b, a)) return a;
  return undefined;
};

const normRoot = (r: string): string => (r.length > 1 ? r.replace(/\/+$/, "") : r);

export const rootCovers = (outer: string, inner: string): boolean => {
  const o = normRoot(outer);
  const i = normRoot(inner);
  return i === o || i.startsWith(o === "/" ? "/" : `${o}/`);
};

export const hostCovers = (outer: string, inner: string): boolean => {
  if (outer === inner) return true;
  if (outer.startsWith("*.")) {
    const suffix = outer.slice(1); // ".example.com"
    if (inner.startsWith("*.")) return inner.slice(1).endsWith(suffix);
    return inner.endsWith(suffix);
  }
  return false;
};

/** Undefined means "no constraint". Both defined: keep only entries covered by the other side. */
function narrowList(
  a: string[] | undefined,
  b: string[] | undefined,
  covers: (outer: string, inner: string) => boolean,
): string[] | undefined {
  if (a === undefined) return b && [...b];
  if (b === undefined) return [...a];
  const out = new Set<string>();
  for (const x of a) if (b.some((y) => covers(y, x))) out.add(x);
  for (const y of b) if (a.some((x) => covers(x, y))) out.add(y);
  return [...out].sort();
}

export function intersectGrant(a: Grant, b: Grant): Grant | undefined {
  const tool = narrowerTool(a.tool, b.tool);
  if (tool === undefined) return undefined;
  const classes = a.classes.filter((c) => b.classes.includes(c)).sort() as ActionClass[];
  if (classes.length === 0) return undefined;
  const ac = a.constraints ?? {};
  const bc = b.constraints ?? {};
  const roots = narrowList(ac.roots, bc.roots, rootCovers);
  const hosts = narrowList(ac.hosts, bc.hosts, hostCovers);
  // An explicitly empty list means "nothing": the grant would be useless, so drop it.
  if ((roots && roots.length === 0) || (hosts && hosts.length === 0)) return undefined;
  const caps = [ac.maxCallsPerRun, bc.maxCallsPerRun].filter((x): x is number => x !== undefined);
  const constraints: Grant["constraints"] = {};
  if (roots) constraints.roots = roots;
  if (hosts) constraints.hosts = hosts;
  if (caps.length) constraints.maxCallsPerRun = Math.min(...caps);
  return { tool, classes, constraints };
}

/** Pairwise intersection of two grant sets, deduplicated and sorted for stable storage. */
export function intersectGrants(a: readonly Grant[], b: readonly Grant[]): Grant[] {
  const out = new Map<string, Grant>();
  for (const x of a) {
    for (const y of b) {
      const g = intersectGrant(x, y);
      if (g) out.set(JSON.stringify(g), g);
    }
  }
  return [...out.entries()]
    .sort(([k1], [k2]) => (k1 < k2 ? -1 : k1 > k2 ? 1 : 0))
    .map(([, g]) => g);
}

export const intersectLayers = (layers: readonly (readonly Grant[])[]): Grant[] => {
  const [first, ...rest] = layers;
  if (!first) return [];
  return rest.reduce<Grant[]>((acc, l) => intersectGrants(acc, l), [...first]);
};

export const grantClasses = (grants: readonly Grant[]): Set<ActionClass> =>
  new Set(grants.flatMap((g) => g.classes));
