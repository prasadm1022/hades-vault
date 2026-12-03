/**
 * Grant narrowing: the effective grant of a run is the intersection of every layer
 * (employee hands, skill request, team, ticket, department ceiling). Intersection only narrows.
 *
 * Supported syntax (anything else is rejected with GrantError, so a typo fails closed):
 *
 * - Tool patterns: an exact name (`fs.read`, `git`), a prefix glob `prefix.*` that matches any
 *   tool whose name starts with `prefix.` (so `git.*` matches `git.push` and `git.remote.add`,
 *   but not `git` itself), or `*` for every tool. Name segments are `[A-Za-z0-9_-]+`.
 * - `roots`: absolute paths (`/home/me/work`, or `C:/work` with a drive letter). Normalised:
 *   backslashes become `/`, duplicate slashes and `.` segments are removed, the trailing slash is
 *   dropped. Any `..` segment, NUL byte or relative path is rejected. A root covers itself and
 *   everything below it on a segment boundary (`/a` covers `/a/b`, not `/ab`).
 * - `hosts`: an exact host name (`api.github.com`) or `*.suffix` (`*.github.com`), which matches
 *   any subdomain at any depth but not the apex. Lowercased, trailing dot removed. A bare `*` is
 *   not supported: leave `hosts` out on a layer to mean "this layer adds no host limit".
 * - `maxCallsPerRun`: the minimum wins.
 *
 * Within one layer the grants are a union (any of them may permit a call). Across layers they
 * intersect pairwise. An absent constraint means "this layer does not limit that dimension";
 * when two layers both constrain it, the result is the intersection, which can be an empty list
 * (meaning nothing is allowed in that dimension), never a wider one.
 */
import { ActionClass, canonicalJson, Grant } from "@hades/schemas";
import { GrantError } from "./errors";

type Constraints = Grant["constraints"];

const SEG = "[A-Za-z0-9_-]+";
const EXACT_RE = new RegExp(`^${SEG}(?:\\.${SEG})*$`);
const PREFIX_RE = new RegExp(`^(${SEG}(?:\\.${SEG})*)\\.\\*$`);
const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST_RE = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})*$`);

/** Hard cap on the size of a narrowed grant set; a combinatorial blow-up fails closed. */
export const MAX_GRANTS = 512;

export type ToolPattern =
  { kind: "any" } | { kind: "exact"; name: string } | { kind: "prefix"; prefix: string };

export function isValidToolName(name: string): boolean {
  return name.length <= 128 && EXACT_RE.test(name);
}

export function parseToolPattern(p: string): ToolPattern {
  if (p === "*") return { kind: "any" };
  if (p.length <= 128 && EXACT_RE.test(p)) return { kind: "exact", name: p };
  const m = p.length <= 130 ? PREFIX_RE.exec(p) : null;
  if (m) return { kind: "prefix", prefix: m[1] as string };
  throw new GrantError(`unsupported tool pattern`);
}

const patternString = (p: ToolPattern): string =>
  p.kind === "any" ? "*" : p.kind === "exact" ? p.name : `${p.prefix}.*`;

export function toolMatches(pattern: string, tool: string): boolean {
  if (!isValidToolName(tool)) return false;
  let p: ToolPattern;
  try {
    p = parseToolPattern(pattern);
  } catch {
    return false;
  }
  if (p.kind === "any") return true;
  if (p.kind === "exact") return p.name === tool;
  return tool.startsWith(`${p.prefix}.`);
}

/** The set of tool names matched by both patterns, as a pattern, or undefined if empty. */
export function intersectToolPatterns(a: string, b: string): string | undefined {
  const pa = parseToolPattern(a);
  const pb = parseToolPattern(b);
  if (pa.kind === "any") return patternString(pb);
  if (pb.kind === "any") return patternString(pa);
  if (pa.kind === "exact") return toolMatches(b, pa.name) ? pa.name : undefined;
  if (pb.kind === "exact") return toolMatches(a, pb.name) ? pb.name : undefined;
  // Both prefixes: one must be contained in the other on a segment boundary.
  const xa = `${pa.prefix}.`;
  const xb = `${pb.prefix}.`;
  if (xa.startsWith(xb)) return patternString(pa);
  if (xb.startsWith(xa)) return patternString(pb);
  return undefined;
}

// ---------------------------------------------------------------- roots

export function normaliseRoot(root: string): string {
  if (typeof root !== "string" || root.length === 0 || root.length > 4096) {
    throw new GrantError("root must be a non-empty path");
  }
  if (root.includes("\0")) throw new GrantError("root contains NUL");
  let p = root.replace(/\\/g, "/");
  let drive = "";
  const dm = /^([A-Za-z]):\//.exec(p);
  if (dm) {
    drive = `${(dm[1] as string).toUpperCase()}:`;
    p = p.slice(2);
  }
  if (!p.startsWith("/")) throw new GrantError("root must be absolute");
  const segs: string[] = [];
  for (const s of p.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") throw new GrantError("root must not contain '..'");
    segs.push(s);
  }
  return `${drive}/${segs.join("/")}`;
}

/** True when `outer` covers `inner` (both normalised). */
export function rootCovers(outer: string, inner: string): boolean {
  if (outer === inner) return true;
  const base = outer.endsWith("/") ? outer : `${outer}/`;
  return inner.startsWith(base);
}

/** Intersection of two root sets: the narrower of each overlapping pair. */
export function intersectRoots(a: string[], b: string[]): string[] {
  const na = a.map(normaliseRoot);
  const nb = b.map(normaliseRoot);
  const out: string[] = [];
  for (const x of na) {
    for (const y of nb) {
      if (rootCovers(x, y)) out.push(y);
      else if (rootCovers(y, x)) out.push(x);
    }
  }
  return minimiseRoots(out);
}

/** Dedupe and drop roots already covered by another root in the set. */
function minimiseRoots(roots: string[]): string[] {
  const uniq = [...new Set(roots)].sort();
  return uniq.filter((r) => !uniq.some((o) => o !== r && rootCovers(o, r)));
}

/** True when `path` (an absolute path) is inside one of `roots`. Undefined roots means no limit. */
export function pathAllowed(roots: string[] | undefined, path: string): boolean {
  if (roots === undefined) return true;
  let p: string;
  try {
    p = normaliseRoot(path);
  } catch {
    return false;
  }
  return roots.some((r) => rootCovers(normaliseRoot(r), p));
}

// ---------------------------------------------------------------- hosts

export type HostPattern = { kind: "exact"; host: string } | { kind: "suffix"; suffix: string };

export function normaliseHost(h: string): string {
  let s = h.trim().toLowerCase();
  if (s.endsWith(".")) s = s.slice(0, -1);
  // Bracketed IPv6 literals are allowed as exact hosts. They are rewritten to the form the URL
  // parser produces (`[::ffff:127.0.0.1]` becomes `[::ffff:7f00:1]`), because that is the
  // spelling the broker compares against; without it a grant and a request for the same
  // address could silently never match.
  if (/^\[[0-9a-f:.]+\]$/.test(s)) {
    try {
      return new URL(`http://${s}/`).hostname;
    } catch {
      throw new GrantError("invalid host");
    }
  }
  if (s.length === 0 || s.length > 253 || !HOST_RE.test(s)) {
    throw new GrantError("invalid host");
  }
  return s;
}

export function parseHostPattern(p: string): HostPattern {
  if (typeof p !== "string") throw new GrantError("invalid host pattern");
  if (p.startsWith("*.")) return { kind: "suffix", suffix: normaliseHost(p.slice(2)) };
  return { kind: "exact", host: normaliseHost(p) };
}

const hostPatternString = (p: HostPattern): string =>
  p.kind === "exact" ? p.host : `*.${p.suffix}`;

export function hostMatches(pattern: string, host: string): boolean {
  let p: HostPattern;
  let h: string;
  try {
    p = parseHostPattern(pattern);
    h = normaliseHost(host);
  } catch {
    return false;
  }
  if (p.kind === "exact") return p.host === h;
  return h.endsWith(`.${p.suffix}`);
}

export function hostAllowed(hosts: string[] | undefined, host: string): boolean {
  if (hosts === undefined) return true;
  return hosts.some((p) => hostMatches(p, host));
}

export function intersectHosts(a: string[], b: string[]): string[] {
  const out: string[] = [];
  for (const xs of a) {
    for (const ys of b) {
      const x = parseHostPattern(xs);
      const y = parseHostPattern(ys);
      if (x.kind === "exact") {
        if (hostMatches(ys, x.host)) out.push(x.host);
      } else if (y.kind === "exact") {
        if (hostMatches(xs, y.host)) out.push(y.host);
      } else if (x.suffix === y.suffix || x.suffix.endsWith(`.${y.suffix}`)) {
        out.push(hostPatternString(x));
      } else if (y.suffix.endsWith(`.${x.suffix}`)) {
        out.push(hostPatternString(y));
      }
    }
  }
  return minimiseHosts(out);
}

/** True when host pattern `outer` matches every host `inner` matches. */
export function hostPatternCovers(outer: string, inner: string): boolean {
  const o = parseHostPattern(outer);
  const i = parseHostPattern(inner);
  if (o.kind === "exact") return i.kind === "exact" && i.host === o.host;
  const h = i.kind === "exact" ? i.host : i.suffix;
  return i.kind === "exact"
    ? h.endsWith(`.${o.suffix}`)
    : h === o.suffix || h.endsWith(`.${o.suffix}`);
}

function minimiseHosts(hosts: string[]): string[] {
  const uniq = [...new Set(hosts.map((h) => hostPatternString(parseHostPattern(h))))].sort();
  return uniq.filter((h) => !uniq.some((o) => o !== h && hostPatternCovers(o, h)));
}

// ---------------------------------------------------------------- grants

export function intersectConstraints(a: Constraints, b: Constraints): Constraints {
  const out: Constraints = {};
  if (a.roots !== undefined && b.roots !== undefined) out.roots = intersectRoots(a.roots, b.roots);
  else if (a.roots !== undefined || b.roots !== undefined) {
    out.roots = minimiseRoots(((a.roots ?? b.roots) as string[]).map(normaliseRoot));
  }
  if (a.hosts !== undefined && b.hosts !== undefined) out.hosts = intersectHosts(a.hosts, b.hosts);
  else if (a.hosts !== undefined || b.hosts !== undefined) {
    out.hosts = normaliseHostList((a.hosts ?? b.hosts) as string[]);
  }
  if (a.maxCallsPerRun !== undefined || b.maxCallsPerRun !== undefined) {
    out.maxCallsPerRun = Math.min(
      a.maxCallsPerRun ?? Number.MAX_SAFE_INTEGER,
      b.maxCallsPerRun ?? Number.MAX_SAFE_INTEGER,
    );
  }
  return out;
}

const normaliseHostList = (hosts: string[]): string[] => minimiseHosts(hosts);

/** Validate and normalise one grant (patterns, roots, hosts); throws GrantError when invalid. */
export function normaliseGrant(input: unknown): Grant {
  const parsed = Grant.safeParse(input);
  if (!parsed.success) throw new GrantError("grant does not match the schema");
  const g = parsed.data;
  const tool = patternString(parseToolPattern(g.tool));
  const classes = [...new Set(g.classes)].sort();
  const constraints = intersectConstraints(g.constraints, {});
  return { tool, classes, constraints };
}

export function intersectGrants(a: Grant, b: Grant): Grant | undefined {
  const tool = intersectToolPatterns(a.tool, b.tool);
  if (tool === undefined) return undefined;
  const classes = a.classes.filter((c) => b.classes.includes(c));
  if (classes.length === 0) return undefined;
  return {
    tool,
    classes: [...new Set(classes)].sort(),
    constraints: intersectConstraints(a.constraints, b.constraints),
  };
}

/**
 * Intersect grant layers. Each layer is a union of grants; the result is the union of every
 * pairwise intersection, so a (tool, class) is allowed by the result only when every layer
 * allows it, and its constraints are no wider than any layer's.
 *
 * Zero layers is refused rather than read as "everything": an empty policy fails closed.
 */
export function narrow(layers: Grant[][]): Grant[] {
  if (!Array.isArray(layers) || layers.length === 0) {
    throw new GrantError("at least one grant layer is required");
  }
  let acc = dedupe((layers[0] as Grant[]).map(normaliseGrant));
  for (const layer of layers.slice(1)) {
    const norm = layer.map(normaliseGrant);
    const next: Grant[] = [];
    for (const a of acc) {
      for (const b of norm) {
        const g = intersectGrants(a, b);
        if (g) next.push(g);
        if (next.length > MAX_GRANTS * 4) throw new GrantError("grant intersection too large");
      }
    }
    acc = dedupe(next);
  }
  if (acc.length > MAX_GRANTS) throw new GrantError("grant intersection too large");
  return acc;
}

function dedupe(grants: Grant[]): Grant[] {
  const seen = new Map<string, Grant>();
  for (const g of grants) seen.set(canonicalJson(g), g);
  return [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, g]) => g);
}

/**
 * What one call touches, for holding it to a grant's `roots` and `hosts` (finding F8). A path may
 * be relative, as the runtime's file tools take it: it is read from the first root of the grant
 * that is being tried, exactly as the tool will read it.
 */
export interface GrantTarget {
  paths?: string[];
  hosts?: string[];
  /** The grant must name hosts: for this call "no host limit" is not enough. */
  requireHosts?: boolean;
}

/** Does this one grant allow every path and host the call touches? Lexical: tools check real paths. */
export function grantAllows(g: Grant, t: GrantTarget): boolean {
  const roots = g.constraints.roots;
  for (const p of t.paths ?? []) {
    if (roots === undefined) continue;
    if (roots.length === 0) return false;
    const full = /^([A-Za-z]:)?[\\/]/.test(p) ? p : `${roots[0]}/${p}`;
    if (!pathAllowed(roots, full)) return false;
  }
  for (const h of t.hosts ?? []) {
    if (
      g.constraints.hosts === undefined
        ? t.requireHosts === true
        : !hostAllowed(g.constraints.hosts, h)
    )
      return false;
  }
  return true;
}

/**
 * What the grants allow for one (tool, class), judged one grant at a time. `candidates` are the
 * grants that match the tool and class and, when a `target` is given, allow every path and host it
 * names. `constraints` are the first candidate's own, never a mix: roots from one grant paired with
 * the call cap of another would allow what neither granted (the reviewer's `/a` cap 1 and `/b`
 * cap 100 gave 100 calls into `/a`). A caller that counts calls tries the candidates in order and
 * runs the call under the first that has room, with that grant's constraints alone.
 */
export interface EffectiveGrant {
  tool: string;
  actionClass: ActionClass;
  constraints: Constraints;
  /** The tool patterns of the candidates. */
  matched: string[];
  /** Each grant that could allow the call, in a fixed order, with its own constraints. */
  candidates: Grant[];
}

export function resolveGrant(
  grants: Grant[],
  tool: string,
  actionClass: ActionClass,
  target?: GrantTarget,
): EffectiveGrant | undefined {
  const candidates = grants.filter(
    (g) =>
      g.classes.includes(actionClass) &&
      toolMatches(g.tool, tool) &&
      (target === undefined || safeAllows(g, target)),
  );
  const first = candidates[0];
  if (first === undefined) return undefined;
  return {
    tool,
    actionClass,
    constraints: { ...first.constraints },
    matched: candidates.map((g) => g.tool),
    candidates,
  };
}

/** A path or host that cannot be read (a `..`, a bad host name) is not allowed. */
function safeAllows(g: Grant, t: GrantTarget): boolean {
  try {
    return grantAllows(g, t);
  } catch {
    return false;
  }
}
