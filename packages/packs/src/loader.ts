import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEPARTMENTS, SopDefinition, SopRegistry } from "@hades/org";
import { RoleTemplate, SkillLevel, type Grant, type ScanFinding } from "@hades/schemas";
import {
  ScanPolicy,
  frontMatterLineCount,
  loadSkillDir,
  scanSkill,
  type LoadedSkill,
} from "@hades/skills";
import { grantViolation, requiresViolation } from "./ceiling";
import { fail } from "./errors";
import { sopProblems } from "./evidence";
import { PERMISSIVE_LICENSES, PackManifest } from "./schema";

/** Set by the build (`scripts/build.mjs`) and by nothing else: this code is running from `dist/hades.mjs`. */
declare const __HADES_BUNDLED__: boolean | undefined;

/**
 * Where the packs that ship with hades live. From source that is `packages/packs/packs`, next to `src`.
 * In the bundle every module is `hades.mjs`, so `../packs` would be a folder above `dist/` that this
 * code did not put there (and would then try to load as packs): the build copies the packs to
 * `dist/packs`, and the bundle looks only beside itself. A `hades.mjs` copied away alone has no packs,
 * and `hades packs` says so instead of reaching for another folder.
 */
export const PACKS_ROOT = fileURLToPath(
  new URL(
    typeof __HADES_BUNDLED__ === "boolean" && __HADES_BUNDLED__ ? "./packs" : "../packs",
    import.meta.url,
  ),
);

const MAX_JSON_BYTES = 128 * 1024;

export interface PackSkill {
  /** Directory the skill was read from; install reads it again and compares the hash. */
  dir: string;
  skill: LoadedSkill;
  /** Everything the scanner found. Anything that blocks at `scanLevel` stopped the load. */
  findings: ScanFinding[];
}

export interface LoadedPack {
  dir: string;
  manifest: PackManifest;
  roles: RoleTemplate[];
  sops: SopDefinition[];
  skills: PackSkill[];
}

export interface LoadOptions {
  /** The level the scanner policy is applied at. Packs are meant for `team` and above. */
  scanLevel?: SkillLevel;
  policy?: ScanPolicy;
}

/** A regular file or directory, never a link: a pack must not point outside itself. */
async function kind(path: string): Promise<"file" | "dir" | "other" | "none"> {
  try {
    const st = await lstat(path);
    if (st.isSymbolicLink()) return "other";
    return st.isFile() ? "file" : st.isDirectory() ? "dir" : "other";
  } catch {
    return "none";
  }
}

async function readJson(path: string, pack: string): Promise<unknown> {
  if ((await kind(path)) !== "file") fail("missing-file", `${path} is not a regular file`, pack);
  const text = await readFile(path, "utf8");
  if (Buffer.byteLength(text) > MAX_JSON_BYTES) fail("bad-file", `${path} is too large`, pack);
  try {
    return JSON.parse(text);
  } catch {
    return fail("bad-file", `${path} is not valid JSON`, pack);
  }
}

/** Names in `dir` (empty when the directory is absent), refusing links and odd entries. */
async function entries(dir: string, pack: string): Promise<string[]> {
  const k = await kind(dir);
  if (k === "none") return [];
  if (k !== "dir") fail("bad-file", `${dir} is not a directory`, pack);
  return (await readdir(dir)).sort();
}

async function readPartDir<T>(
  dir: string,
  listed: readonly string[],
  pack: string,
  parse: (id: string, raw: unknown) => T,
): Promise<T[]> {
  const present = await entries(dir, pack);
  const files = present.map((f) => (f.endsWith(".json") ? f.slice(0, -5) : f));
  for (const f of present) {
    if (!f.endsWith(".json")) fail("unlisted-file", `${dir}/${f} is not a .json file`, pack);
  }
  for (const id of files) {
    if (!listed.includes(id)) fail("unlisted-file", `${dir}/${id}.json is not in pack.json`, pack);
  }
  const out: T[] = [];
  for (const id of listed) {
    if (!files.includes(id)) fail("missing-file", `${dir}/${id}.json is listed but absent`, pack);
    out.push(parse(id, await readJson(join(dir, `${id}.json`), pack)));
  }
  return out;
}

function checkRole(raw: unknown, id: string, m: PackManifest): RoleTemplate {
  const parsed = RoleTemplate.safeParse(raw);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    return fail("invalid-role", `role ${id}: ${i?.path.join(".") || "root"}: ${i?.message}`, m.id);
  }
  const role = parsed.data;
  const dept = DEPARTMENTS[m.department];
  if (role.id !== id) fail("invalid-role", `role file ${id} holds id ${role.id}`, m.id);
  if (role.department !== m.department) {
    fail("invalid-role", `role ${id} belongs to ${role.department}, not ${m.department}`, m.id);
  }
  if (!dept.teams.some((t) => t.name === role.team)) {
    fail("invalid-role", `role ${id}: ${m.department} has no team "${role.team}"`, m.id);
  }
  if (role.defaultTier !== "teacher") {
    fail("invalid-role", `role ${id}: new employees start at the teacher tier`, m.id);
  }
  for (const g of role.defaultGrants) {
    const why = grantViolation(g, m.department);
    if (why) fail(why.code, `role ${id}: ${why.message}`, m.id);
  }
  const dup = role.defaultSkills.find((s, i) => role.defaultSkills.indexOf(s) !== i);
  if (dup) fail("invalid-role", `role ${id} lists skill ${dup} twice`, m.id);
  for (const s of role.defaultSkills) {
    if (!m.skills.includes(s)) {
      fail("invalid-role", `role ${id}: default skill ${s} is not in this pack`, m.id);
    }
  }
  return role;
}

function checkSop(raw: unknown, id: string, m: PackManifest, roles: RoleTemplate[]): SopDefinition {
  const parsed = SopDefinition.safeParse(raw);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    return fail("invalid-sop", `sop ${id}: ${i?.path.join(".") || "root"}: ${i?.message}`, m.id);
  }
  const def = parsed.data;
  if (def.id !== id) fail("invalid-sop", `sop file ${id} holds id ${def.id}`, m.id);
  if (def.department !== m.department) {
    fail("invalid-sop", `sop ${id} is for ${def.department}, not ${m.department}`, m.id);
  }
  const grants = new Map<string, readonly Grant[]>(roles.map((r) => [r.id, r.defaultGrants]));
  const problems = sopProblems(def, grants);
  if (problems.length) fail("unsatisfiable", `sop ${id}: ${problems.join("; ")}`, m.id);
  return def;
}

async function checkSkill(
  dir: string,
  name: string,
  m: PackManifest,
  opts: LoadOptions,
): Promise<PackSkill> {
  let skill: LoadedSkill;
  try {
    skill = await loadSkillDir(dir, { mode: "strict" });
  } catch (e) {
    return fail(
      "invalid-skill",
      `skill ${name}: ${e instanceof Error ? e.message : "unreadable"}`,
      m.id,
    );
  }
  const mf = skill.manifest;
  if (mf.name !== name) fail("invalid-skill", `skill directory ${name} holds ${mf.name}`, m.id);
  if (!PERMISSIVE_LICENSES.includes(mf.license)) {
    fail("invalid-skill", `skill ${name}: license "${mf.license}" is not permissive`, m.id);
  }
  const why = requiresViolation(mf.requires, m.department);
  if (why) fail(why.code, `skill ${name}: ${why.message}`, m.id);
  for (const t of mf.taskTypes) {
    if (!t.startsWith(`${m.department}.`)) {
      fail("invalid-skill", `skill ${name}: task type ${t} is not in ${m.department}`, m.id);
    }
  }
  const findings = scanSkill({
    manifest: mf,
    files: skill.files,
    frontMatterLines: frontMatterLineCount(skill.bodyStartLine),
  });
  const policy = opts.policy ?? new ScanPolicy();
  const verdict = policy.decide(findings, SkillLevel.parse(opts.scanLevel ?? "team"));
  if (verdict.decision === "block") {
    const rules = [...new Set(verdict.blocking.map((f) => f.rule))].join(", ");
    fail("scan-blocked", `skill ${name} is blocked by the scanner: ${rules}`, m.id);
  }
  return { dir, skill, findings };
}

/** Read and validate one pack directory. Anything wrong is a `PackError`; nothing is half-loaded. */
export async function loadPack(dir: string, opts: LoadOptions = {}): Promise<LoadedPack> {
  const raw = await readJson(join(dir, "pack.json"), dir);
  const parsed = PackManifest.safeParse(raw);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    return fail(
      "invalid-manifest",
      `${dir}/pack.json: ${i?.path.join(".") || "root"}: ${i?.message}`,
    );
  }
  const m = parsed.data;
  const dirName = dir
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop();
  if (m.id !== dirName)
    fail("invalid-manifest", `pack id ${m.id} does not match directory ${dirName}`);
  if ((await kind(join(dir, "README.md"))) !== "file")
    fail("missing-file", "README.md is missing", m.id);

  const top = await entries(dir, m.id);
  for (const e of top) {
    if (!["pack.json", "README.md", "roles", "sops", "skills"].includes(e)) {
      fail("unlisted-file", `unexpected entry ${e} in the pack`, m.id);
    }
  }

  const roles = await readPartDir(join(dir, "roles"), m.roles, m.id, (id, r) =>
    checkRole(r, id, m),
  );
  const sops = await readPartDir(join(dir, "sops"), m.sops, m.id, (id, r) =>
    checkSop(r, id, m, roles),
  );
  for (const r of m.genericRoles)
    if (!roles.some((x) => x.id === r)) fail("invalid-manifest", `unknown generic role ${r}`, m.id);

  const skillsDir = join(dir, "skills");
  const present = await entries(skillsDir, m.id);
  for (const s of present) {
    if (!m.skills.includes(s)) fail("unlisted-file", `skills/${s} is not in pack.json`, m.id);
  }
  const skills: PackSkill[] = [];
  for (const name of m.skills) {
    if (!present.includes(name)) fail("missing-file", `skills/${name} is listed but absent`, m.id);
    skills.push(await checkSkill(join(skillsDir, name), name, m, opts));
  }
  return { dir, manifest: m, roles, sops, skills };
}

/**
 * Cross-pack rules: ids and names are unique across packs, and no two SOPs claim one task type.
 * Used by `loadAllPacks` and again by `installPacks` for whatever set it is given.
 */
export function assertPacksConsistent(packs: readonly LoadedPack[]): void {
  const seen = new Map<string, string>();
  const claim = (what: string, key: string, pack: string): void => {
    const id = `${what}:${key}`;
    const prev = seen.get(id);
    if (prev !== undefined)
      fail("duplicate", `${what} ${key} is defined by both ${prev} and ${pack}`);
    seen.set(id, pack);
  };
  for (const p of packs) {
    claim("pack", p.manifest.id, p.manifest.id);
    for (const r of p.roles) claim("role", r.id, p.manifest.id);
    for (const s of p.sops) claim("sop", s.id, p.manifest.id);
    for (const s of p.skills) claim("skill", s.skill.manifest.name, p.manifest.id);
  }
  try {
    new SopRegistry(packs.flatMap((p) => p.sops));
  } catch (e) {
    fail("duplicate", e instanceof Error ? e.message : "SOP task types clash");
  }
}

/** Load every pack under `root` (default: the packs that ship with hades). */
export async function loadAllPacks(
  root: string = PACKS_ROOT,
  opts: LoadOptions = {},
): Promise<LoadedPack[]> {
  const names = await entries(root, "packs");
  const packs: LoadedPack[] = [];
  for (const name of names) {
    if ((await kind(join(root, name))) !== "dir")
      fail("bad-file", `${root}/${name} is not a pack directory`);
    packs.push(await loadPack(join(root, name), opts));
  }
  assertPacksConsistent(packs);
  return packs;
}
