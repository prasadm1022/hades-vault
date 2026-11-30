import type { Grant, SkillLevel, SkillManifest } from "@hades/schemas";
import { SkillError } from "./errors";
import { SIGNATURE_FILE, SKILL_FILE, type LoadedSkill } from "./files";
import { levelRank, type SkillRegistry, type SkillSummary } from "./registry";

/** Where a library gets skills from. The registry implements this; tests use fakes. */
export interface SkillSource {
  summaries(): Promise<SkillSummary[]>;
  /** Active skills that failed verification and were left out of `summaries`. */
  skipped?(): Promise<SkippedSkill[]>;
  open(name: string, level: SkillLevel, version?: string): Promise<LoadedSkill>;
}

export interface SkippedSkill {
  name: string;
  level: SkillLevel;
  version: string;
  code: string;
}

export interface SkillDescription {
  name: string;
  description: string;
}

export interface SkillResource {
  path: string;
  size: number;
}

/** A skill's full content, fetched only when the agent decides to use it. */
export interface LoadedSkillContent {
  name: string;
  version: string;
  level: SkillLevel;
  contentHash: string;
  manifest: SkillManifest;
  body: string;
  /**
   * Quarantined skill bodies are untrusted content: the runtime must treat them like web
   * content (tainting the run), not as instructions with authority.
   */
  untrusted: boolean;
  resources: SkillResource[];
  readResource(path: string): Uint8Array;
}

export interface RouteResult {
  name: string;
  /** "task-type" beats "keywords"; within a tier, higher score first, then name. */
  match: "task-type" | "keywords";
  score: number;
}

const STOP = new Set(
  (
    "a an and are as at be by for from has have in is it its of on or that the this to was " +
    "were will with use used using when you your how what which who into over via do does can"
  ).split(" "),
);

export function tokenize(text: string): string[] {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOP.has(t));
}

/**
 * Progressive disclosure over a set of skills: `describeAll` exposes only names and
 * descriptions (cheap to put in a prompt), `load` fetches a body on demand and re-checks its
 * content hash. When one name exists at several levels, the highest level wins.
 */
export class SkillLibrary {
  private readonly byName = new Map<string, SkillSummary>();

  private constructor(
    private readonly source: SkillSource,
    summaries: SkillSummary[],
    /** Skills the source refused to offer (tampered, revoked, unsigned); never loadable. */
    readonly skipped: SkippedSkill[],
  ) {
    for (const s of summaries) {
      const prev = this.byName.get(s.name);
      if (!prev || levelRank(s.level) > levelRank(prev.level)) this.byName.set(s.name, s);
    }
  }

  static async create(source: SkillSource): Promise<SkillLibrary> {
    return new SkillLibrary(source, await source.summaries(), (await source.skipped?.()) ?? []);
  }

  static async fromRegistry(
    registry: SkillRegistry,
    levels?: readonly SkillLevel[],
  ): Promise<SkillLibrary> {
    const inspection = await registry.inspect(levels);
    const skipped: SkippedSkill[] = inspection.skipped;
    return new SkillLibrary(
      {
        summaries: async () => inspection.summaries,
        open: (name, level, version) => registry.open(name, level, version),
      },
      inspection.summaries,
      skipped,
    );
  }

  /** Names and descriptions only, sorted by name. */
  describeAll(): SkillDescription[] {
    return [...this.byName.values()]
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((s) => ({ name: s.name, description: s.description }));
  }

  summary(name: string): SkillSummary | undefined {
    return this.byName.get(name);
  }

  async load(name: string): Promise<LoadedSkillContent> {
    const s = this.byName.get(name);
    if (!s) throw new SkillError("not-found", `no skill named ${JSON.stringify(name)}`);
    const skill = await this.source.open(s.name, s.level, s.version);
    if (skill.contentHash !== s.contentHash) {
      throw new SkillError("tampered-at-rest", `${name} changed since it was listed`);
    }
    const resources = skill.files.filter((f) => f.path !== SKILL_FILE && f.path !== SIGNATURE_FILE);
    return {
      name: s.name,
      version: s.version,
      level: s.level,
      contentHash: skill.contentHash,
      manifest: skill.manifest,
      body: skill.body,
      untrusted: s.level === "quarantine",
      resources: resources.map((f) => ({ path: f.path, size: f.bytes.byteLength })),
      readResource: (path: string): Uint8Array => {
        const f = resources.find((r) => r.path === path);
        if (!f) throw new SkillError("not-found", `${name} has no resource ${path}`);
        return new Uint8Array(f.bytes);
      },
    };
  }

  /**
   * The grant layer for the named skills, from their declared `requires` (see `grantLayer`).
   * Unknown names are an error: a run must not silently lose or gain a layer.
   */
  grantLayerFor(names: readonly string[]): Grant[] {
    return grantLayer(
      names.map((n) => {
        const s = this.byName.get(n);
        if (!s) throw new SkillError("not-found", `no skill named ${JSON.stringify(n)}`);
        return { level: s.level, manifest: { requires: s.requires } };
      }),
    );
  }

  /**
   * Pick skills for a task. Exact `task-types` matches come first; then skills whose name and
   * description share keywords with `text`. Deterministic: ties break by level, then name.
   */
  route(task: { taskType?: string; text?: string }, opts: { limit?: number } = {}): RouteResult[] {
    const limit = opts.limit ?? 3;
    const query = new Set(tokenize(task.text ?? ""));
    const results: (RouteResult & { level: SkillLevel })[] = [];
    for (const s of this.byName.values()) {
      if (task.taskType && s.taskTypes.includes(task.taskType)) {
        results.push({ name: s.name, match: "task-type", score: 1000, level: s.level });
        continue;
      }
      if (query.size === 0) continue;
      const nameTokens = new Set(tokenize(s.name));
      const descTokens = new Set(tokenize(s.description));
      let score = 0;
      for (const q of query) {
        if (nameTokens.has(q)) score += 2;
        if (descTokens.has(q)) score += 1;
      }
      if (score > 0) results.push({ name: s.name, match: "keywords", score, level: s.level });
    }
    results.sort(
      (a, b) =>
        b.score - a.score ||
        levelRank(b.level) - levelRank(a.level) ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
    return results.slice(0, limit).map(({ name, match, score }) => ({ name, match, score }));
  }
}

/**
 * Derive the skill grant layer for a run from the skills it loaded: one grant per requested
 * tool, carrying the skill's declared classes and, as a constraint, its declared hosts (an
 * empty host list means no network). A skill that declares no classes gets "read" only.
 *
 * Fail closed on quarantine: if any loaded skill is quarantined the whole layer is empty, so
 * the intersection with every other layer leaves the run with no tools and no network. A
 * quarantined body in context could otherwise steer tools granted for a trusted skill.
 */
/** Tool names that can send traffic off the machine; only these carry a `hosts` constraint. */
const NETWORK_TOOL = /^(?:\*|net\.|http\.|web\.|browser\.|fetch\.)/;

export function grantLayer(
  skills: readonly { level: SkillLevel; manifest: Pick<SkillManifest, "requires"> }[],
): Grant[] {
  if (skills.some((s) => s.level === "quarantine")) return [];
  const grants: Grant[] = [];
  for (const s of skills) {
    const { tools, hosts, classes } = s.manifest.requires;
    const cls = classes.length ? [...new Set(classes)].sort() : ["read" as const];
    const declared = [...new Set(hosts)].sort();
    for (const tool of [...new Set(tools)].sort()) {
      // A skill that declares hosts passes them on. With none declared, only network tools carry the
      // empty list ("no hosts"); an empty list on a local tool
      // would mean "no hosts" and make every intersection with it empty, so a skill that needs
      // no network would strip the run of the very tools it asks for.
      grants.push({
        tool,
        classes: cls,
        constraints: declared.length
          ? { hosts: declared }
          : NETWORK_TOOL.test(tool)
            ? { hosts: [] }
            : {},
      });
    }
  }
  return grants;
}
