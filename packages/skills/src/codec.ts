import { SkillManifest } from "@hades/schemas";
import semver from "semver";
import { isMap, isScalar, parseDocument, stringify } from "yaml";
import { SkillError } from "./errors";

/**
 * SKILL.md codec. The file is YAML front matter between `---` fences followed by a markdown body,
 * as in the Agent Skills layout, with hades fields (`license`, `version`, `requires`,
 * `task-types`, `origin`).
 *
 * strict  : unknown keys anywhere in the front matter are an error. Used for everything we sign.
 * lenient : unknown keys are dropped with a warning. Used for importing community skills into
 *           quarantine, where the Agent Skills format allows extra fields we do not understand.
 */
export type CodecMode = "strict" | "lenient";

export interface ParsedSkillMd {
  manifest: SkillManifest;
  body: string;
  warnings: string[];
  /** 1-based line number of the first body line in the original text (for scanner findings). */
  bodyStartLine: number;
}

const TOP_KEYS = [
  "name",
  "description",
  "license",
  "version",
  "requires",
  "task-types",
  "origin",
] as const;
const REQUIRES_KEYS = ["tools", "hosts", "classes"];
const ORIGIN_KEYS = ["url", "commit", "license"];

/** Front matter larger than this is refused before YAML parsing; real manifests are tiny. */
export const MAX_FRONT_MATTER_BYTES = 16 * 1024;

/**
 * SPDX license expression, syntactically: ids joined by AND / OR / WITH, optional parens.
 * We do not ship the SPDX list; the license policy check in CI covers the id set.
 */
const SPDX_ID = /^(?:LicenseRef-[A-Za-z0-9.-]+|[A-Za-z0-9][A-Za-z0-9.+-]*)$/;
export function isSpdxExpression(s: string): boolean {
  const tokens = s
    .replace(/[()]/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  if (tokens.length === 0 || tokens.length % 2 === 0) return false;
  let depth = 0;
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")" && --depth < 0) return false;
  }
  if (depth !== 0) return false;
  return tokens.every((t, i) => (i % 2 === 0 ? SPDX_ID.test(t) : /^(AND|OR|WITH)$/.test(t)));
}

const FENCE_OPEN = /^---[ \t]*\r?\n/;
const FENCE_CLOSE = /\r?\n---[ \t]*(?:\r?\n|$)/;

export function parseSkillMd(text: string, opts: { mode?: CodecMode } = {}): ParsedSkillMd {
  const mode = opts.mode ?? "strict";
  const warnings: string[] = [];
  // A leading BOM is tolerated (editors add it) but nothing else may precede the fence.
  const src = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const open = FENCE_OPEN.exec(src);
  if (!open) throw new SkillError("bad-front-matter", "SKILL.md must start with a --- fence");
  const rest = src.slice(open[0].length);
  const close = FENCE_CLOSE.exec("\n" + rest);
  if (!close) throw new SkillError("bad-front-matter", "front matter has no closing --- fence");
  // `close.index` is relative to "\n" + rest, so the fence's newline sits at rest[close.index - 1].
  const yamlText = rest.slice(0, Math.max(0, close.index - 1));
  if (Buffer.byteLength(yamlText) > MAX_FRONT_MATTER_BYTES) {
    throw new SkillError("bad-front-matter", "front matter is too large");
  }
  const body = rest.slice(close.index - 1 + close[0].length);
  const bodyStartLine = src.slice(0, src.length - body.length).split("\n").length;

  // Aliases are disabled outright: no legitimate manifest needs them, and they are the
  // vehicle for entity-expansion attacks.
  const doc = parseDocument(yamlText, { uniqueKeys: true, prettyErrors: false });
  if (doc.errors.length > 0) {
    throw new SkillError("bad-front-matter", `YAML error: ${doc.errors[0]?.message ?? "unknown"}`);
  }
  if (!isMap(doc.contents)) {
    throw new SkillError("bad-front-matter", "front matter must be a YAML mapping");
  }
  for (const item of doc.contents.items) {
    if (!isScalar(item.key) || typeof item.key.value !== "string") {
      throw new SkillError("bad-front-matter", "front matter keys must be strings");
    }
  }
  let raw: unknown;
  try {
    raw = doc.toJS({ maxAliasCount: 0 });
  } catch (e) {
    throw new SkillError("bad-front-matter", `YAML error: ${(e as Error).message}`);
  }
  const fm = raw as Record<string, unknown>;

  const unknown = (where: string, obj: unknown, allowed: readonly string[]): void => {
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return;
    for (const k of Object.keys(obj)) {
      if (allowed.includes(k)) continue;
      const msg = `unknown key ${JSON.stringify(where ? `${where}.${k}` : k)}`;
      if (mode === "strict") throw new SkillError("unknown-key", msg);
      warnings.push(`${msg} ignored`);
      delete (obj as Record<string, unknown>)[k];
    }
  };
  unknown("", fm, TOP_KEYS);
  unknown("requires", fm["requires"], REQUIRES_KEYS);
  unknown("origin", fm["origin"], ORIGIN_KEYS);

  const candidate: Record<string, unknown> = {
    name: fm["name"],
    description: fm["description"],
    license: fm["license"],
    version: fm["version"],
    requires: fm["requires"] ?? undefined,
    taskTypes: fm["task-types"] ?? undefined,
    origin: fm["origin"] ?? undefined,
  };
  const manifest = validateManifest(candidate);
  return { manifest, body, warnings, bodyStartLine };
}

/** Validate a manifest object (camelCase, as in `SkillManifest`). Throws `invalid-manifest`. */
export function validateManifest(candidate: unknown): SkillManifest {
  const res = SkillManifest.safeParse(candidate);
  if (!res.success) {
    const issue = res.error.issues[0];
    const path = issue?.path.join(".") || "(root)";
    throw new SkillError("invalid-manifest", `${path}: ${issue?.message ?? "invalid"}`, {
      issues: res.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }
  const m = res.data;
  if (m.license.trim() === "" || !isSpdxExpression(m.license)) {
    throw new SkillError("invalid-manifest", "license: must be a SPDX license expression");
  }
  if (!semver.valid(m.version)) {
    throw new SkillError("invalid-manifest", "version: not a valid semver");
  }
  if (m.description.trim() === "") {
    throw new SkillError("invalid-manifest", "description: must not be blank");
  }
  return m;
}

/**
 * Write a manifest and body back to SKILL.md text. Key order is fixed and empty optional
 * sections are omitted, so `serialize(parse(serialize(x))) === serialize(x)`.
 */
export function serializeSkillMd(manifest: SkillManifest, body: string): string {
  const m = validateManifest(manifest);
  const fm: Record<string, unknown> = {
    name: m.name,
    description: m.description,
    license: m.license,
    version: m.version,
  };
  const { tools, hosts, classes } = m.requires;
  if (tools.length || hosts.length || classes.length) {
    const req: Record<string, unknown> = {};
    if (tools.length) req["tools"] = tools;
    if (hosts.length) req["hosts"] = hosts;
    if (classes.length) req["classes"] = classes;
    fm["requires"] = req;
  }
  if (m.taskTypes.length) fm["task-types"] = m.taskTypes;
  if (m.origin) {
    const o: Record<string, unknown> = { url: m.origin.url };
    if (m.origin.commit !== undefined) o["commit"] = m.origin.commit;
    if (m.origin.license !== undefined) o["license"] = m.origin.license;
    fm["origin"] = o;
  }
  // lineWidth 0: never fold long descriptions, so the output does not depend on wrapping.
  const yamlText = stringify(fm, { lineWidth: 0, minContentWidth: 0 });
  return `---\n${yamlText}---\n${body}`;
}
