import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  IsoTimestamp,
  SemVer,
  Sha256Hex,
  SkillLevel,
  SkillName,
  type ScanFinding,
  type SkillManifest,
} from "@hades/schemas";
import semver from "semver";
import { z } from "zod";
import type { CodecMode } from "./codec";
import { SkillError } from "./errors";
import { higher, VersionFloors } from "./floors";
import {
  DEFAULT_LIMITS,
  decodeUtf8,
  loadSkillFromFiles,
  readSkillFiles,
  SIGNATURE_FILE,
  type LoadedSkill,
  type SkillFile,
  type SkillLimits,
} from "./files";
import { frontMatterLineCount, ScanPolicy, scanSkill, type ScanVerdict } from "./scanner";
import {
  Keyring,
  parseSignatureFile,
  RevocationList,
  serializeSignature,
  SIGNATURE_REQUIRED_LEVELS,
  verifySkill,
  type SkillSignature,
} from "./signing";

export const LEVEL_ORDER: readonly SkillLevel[] = SkillLevel.options;
export const levelRank = (l: SkillLevel): number => LEVEL_ORDER.indexOf(l);

const VersionRecord = z.strictObject({
  contentHash: Sha256Hex,
  installedAt: IsoTimestamp,
  scan: z.enum(["allow", "warn", "block"]),
  /** Key id that signed it, when a signature verified. */
  signedBy: z.string().optional(),
});
const NameState = z
  .strictObject({
    active: SemVer,
    pinned: z.boolean(),
    // Keys become directory names, so they must be real versions, never path text.
    versions: z.record(SemVer, VersionRecord),
  })
  .refine((s) => s.active in s.versions, "active version is not installed");
type NameState = z.infer<typeof NameState>;

export interface InstalledSkill extends LoadedSkill {
  level: SkillLevel;
  signature?: SkillSignature;
}

export interface InstallResult {
  name: string;
  version: string;
  level: SkillLevel;
  contentHash: string;
  verdict: ScanVerdict;
  signedBy?: string;
  /** True when the exact same content was already installed and nothing changed. */
  unchanged: boolean;
  warnings: string[];
}

export interface RegistryEntry {
  name: string;
  level: SkillLevel;
  active: string;
  pinned: boolean;
  versions: string[];
}

/** What the loader needs to describe a skill without loading its body. */
export interface SkillSummary {
  name: string;
  description: string;
  level: SkillLevel;
  version: string;
  contentHash: string;
  taskTypes: string[];
  requires: SkillManifest["requires"];
}

export interface RegistryInspection {
  summaries: SkillSummary[];
  /** Active skills that failed verification and were left out, with the reason. */
  skipped: { name: string; level: SkillLevel; version: string; code: string }[];
}

export interface RegistryOptions {
  root: string;
  keyring: Keyring;
  policy?: ScanPolicy;
  revocations?: RevocationList;
  limits?: SkillLimits;
  now?: () => Date;
  /** Test seam: runs after files are staged and before they are committed. */
  beforeCommit?: () => Promise<void> | void;
}

/**
 * Directory-based skill registry: `<root>/<level>/<name>/<version>/...` plus a `state.json` per
 * name and level, and a downgrade floor per name in `<root>/floors/` (see `floors.ts`). Every
 * install validates, scans and (team and above) verifies the signature before anything lands;
 * files are written from the bytes already read and checked, never re-copied from the source, so
 * a source that changes mid-install cannot slip content past the checks. Writes are staged under
 * `<root>/.staging` and committed with a rename.
 *
 * Not handled: concurrent writers from several processes (one registry writer at a time).
 */
export class SkillRegistry {
  private readonly policy: ScanPolicy;
  private revocations: RevocationList;
  private readonly limits: SkillLimits;
  private readonly now: () => Date;
  private readonly floors: VersionFloors;

  constructor(private readonly opts: RegistryOptions) {
    this.policy = opts.policy ?? new ScanPolicy();
    this.revocations = opts.revocations ?? RevocationList.empty();
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.now = opts.now ?? (() => new Date());
    this.floors = new VersionFloors(opts.root);
  }

  /**
   * Replace the revocation list. It must verify, be no older than the current one, not be
   * signed by a key the current list revokes, and keep every key revocation already in force.
   */
  setRevocations(signed: unknown): void {
    this.revocations = RevocationList.verify(signed, this.opts.keyring, {
      minSequence: this.revocations.sequence,
      previous: this.revocations,
    });
  }

  /** Directory of one skill at one level. Names and levels become path parts, so check them. */
  private nameDir(level: SkillLevel, name: string): string {
    const lvl = SkillLevel.safeParse(level);
    if (!lvl.success) throw new SkillError("bad-level-change", "unknown skill level");
    const nm = SkillName.safeParse(name);
    if (!nm.success) {
      throw new SkillError(
        "bad-path",
        `bad skill name ${JSON.stringify(String(name).slice(0, 80))}`,
      );
    }
    return join(this.opts.root, lvl.data, nm.data);
  }

  private async readState(level: SkillLevel, name: string): Promise<NameState | undefined> {
    const text = await readFile(join(this.nameDir(level, name), "state.json"), "utf8").catch(
      () => undefined,
    );
    if (text === undefined) return undefined;
    try {
      return NameState.parse(JSON.parse(text));
    } catch {
      throw new SkillError("tampered-at-rest", `state for ${level}/${name} is corrupt`);
    }
  }

  private async writeState(level: SkillLevel, name: string, state: NameState): Promise<void> {
    const dir = this.nameDir(level, name);
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `.state.${randomBytes(6).toString("hex")}.tmp`);
    try {
      await writeFile(tmp, JSON.stringify(NameState.parse(state), null, 2) + "\n", { flag: "wx" });
      await rename(tmp, join(dir, "state.json"));
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }

  /** Install a skill directory at a level. Refuses on any failed check. */
  async install(
    srcDir: string,
    level: SkillLevel,
    opts: { mode?: CodecMode } = {},
  ): Promise<InstallResult> {
    const files = await readSkillFiles(srcDir, this.limits);
    return this.installFiles(files, SkillLevel.parse(level), opts);
  }

  private async installFiles(
    files: SkillFile[],
    level: SkillLevel,
    opts: { mode?: CodecMode },
  ): Promise<InstallResult> {
    // Imported skills may carry extra Agent Skills keys; only quarantine tolerates them.
    const mode = opts.mode ?? (level === "quarantine" ? "lenient" : "strict");
    if (mode === "lenient" && level !== "quarantine" && level !== "personal") {
      throw new SkillError("invalid-manifest", "team level and above require strict manifests");
    }
    const skill = loadSkillFromFiles(files, { mode });
    const { name, version } = skill.manifest;
    // F22: `1.0.0+x` and `1.0.0` have the same precedence. The downgrade checks compare by
    // precedence, `version-exists` and revocations compare the string, so a rebuilt or replayed
    // release under `+something` slipped past all three: an older signed release came back as
    // `+replay` beside the fixed one, and `name@1.0.0` revoked did not name `1.0.0+x`. A release is
    // major.minor.patch with an optional pre-release tag; a rebuild takes a new number.
    if ((semver.parse(version)?.build.length ?? 0) > 0) {
      throw new SkillError(
        "invalid-manifest",
        `${name}@${version}: build metadata (+...) is not allowed in a skill version; ship a new version number instead`,
      );
    }

    // 1. Scan, decided by the target level's policy.
    const findings = scanSkill({
      manifest: skill.manifest,
      files: skill.files,
      frontMatterLines: frontMatterLineCount(skill.bodyStartLine),
    });
    const verdict = this.policy.decide(findings, level);
    if (verdict.decision === "block") {
      throw new SkillError(
        "scan-blocked",
        `${name}@${version} blocked at ${level} by ${verdict.blocking.length} finding(s): ${[
          ...new Set(verdict.blocking.map((f) => f.rule)),
        ].join(", ")}`,
        { findings: verdict.blocking satisfies ScanFinding[] },
      );
    }

    // 2. Version history: same content is a no-op, new content under an old version number is
    //    refused, and anything older than the newest installed at this level, or older than the
    //    registry-wide floor (the highest version ever installed at any level, which outlives
    //    `remove` and `demote`), is a downgrade. The only way back to an older version is
    //    `rollback` to one that is still installed.
    const state = await this.readState(level, name);
    // Read before the no-op check below, so a floor that cannot be trusted refuses every install
    // of the name, a repeat of the same content included, instead of being treated as absent.
    const floor = await this.floors.get(name);
    const existing = state?.versions[version];
    if (existing) {
      if (existing.contentHash !== skill.contentHash) {
        throw new SkillError("version-exists", `${name}@${version} exists with other content`);
      }
      return {
        name,
        version,
        level,
        contentHash: skill.contentHash,
        verdict,
        signedBy: existing.signedBy,
        unchanged: true,
        warnings: skill.warnings,
      };
    }
    const newest = state ? semver.rsort(Object.keys(state.versions))[0] : undefined;
    if (newest && semver.lt(version, newest)) {
      throw new SkillError("downgrade", `${version} is older than installed ${newest}`);
    }
    if (floor && semver.lt(version, floor)) {
      throw new SkillError(
        "downgrade",
        `${name}@${version} is older than ${floor}, the highest version ever installed at any level`,
        { floor },
      );
    }
    const minVersion = higher(newest, floor);

    // 3. Signature and revocation.
    const sigFile = skill.files.find((f) => f.path === SIGNATURE_FILE);
    const signature = sigFile
      ? parseSignatureFile(decodeUtf8(sigFile.bytes, SIGNATURE_FILE))
      : undefined;
    const required = SIGNATURE_REQUIRED_LEVELS.includes(level);
    let signedBy: string | undefined;
    if (required || (signature && level !== "quarantine")) {
      const res = verifySkill({
        manifest: skill.manifest,
        contentHash: skill.contentHash,
        signature,
        keyring: this.opts.keyring,
        level,
        revocations: this.revocations,
        minVersion,
      });
      if (!res.ok) {
        const code =
          res.reason === "revoked" || res.reason === "key-revoked"
            ? "revoked"
            : res.reason === "downgrade"
              ? "downgrade"
              : res.reason === "missing-signature"
                ? "signature-required"
                : "signature-invalid";
        throw new SkillError(code, `${name}@${version} at ${level}: ${res.message}`, {
          reason: res.reason,
        });
      }
      signedBy = res.keyId;
    } else if (this.revocations.find(name, version, skill.contentHash)) {
      throw new SkillError("revoked", `${name}@${version} is revoked`, { reason: "revoked" });
    }

    // 4. Stage, then commit with a rename. Nothing is visible until the rename.
    const stagingRoot = join(this.opts.root, ".staging");
    await mkdir(stagingRoot, { recursive: true });
    const stage = join(stagingRoot, `${name}-${version}-${randomBytes(8).toString("hex")}`);
    try {
      await mkdir(stage);
      for (const f of skill.files) {
        const dest = join(stage, ...f.path.split("/"));
        await mkdir(dirname(dest), { recursive: true });
        // wx: never write through something that already exists at the path.
        await writeFile(dest, f.bytes, { flag: "wx", mode: 0o644 });
      }
      await this.opts.beforeCommit?.();
      const finalDir = join(this.nameDir(level, name), version);
      await mkdir(this.nameDir(level, name), { recursive: true });
      // A version directory without a state record is debris from a crash; replace it.
      await rm(finalDir, { recursive: true, force: true });
      await rename(stage, finalDir);
    } catch (e) {
      await rm(stage, { recursive: true, force: true });
      throw e;
    }
    const versions = { ...(state?.versions ?? {}) };
    versions[version] = {
      contentHash: skill.contentHash,
      installedAt: this.now().toISOString(),
      scan: verdict.decision,
      ...(signedBy ? { signedBy } : {}),
    };
    const pinned = state?.pinned ?? false;
    const active = pinned && state ? state.active : version;
    try {
      // The floor is raised first, so no version is ever visible without the floor covering it.
      // If the state write then fails, the files are taken back out and the floor stays raised:
      // that errs on the refusing side, and installing the same version again still works.
      await this.floors.raise(name, version);
      await this.writeState(level, name, { active, pinned, versions });
    } catch (e) {
      await rm(join(this.nameDir(level, name), version), { recursive: true, force: true });
      throw e;
    }
    return {
      name,
      version,
      level,
      contentHash: skill.contentHash,
      verdict,
      signedBy,
      unchanged: false,
      warnings: skill.warnings,
    };
  }

  /**
   * Open an installed skill. The content hash is recomputed from disk and must match the record,
   * and revocation is re-checked, so tampering or a later revocation is caught at load time.
   */
  async open(name: string, level: SkillLevel, version?: string): Promise<InstalledSkill> {
    const state = await this.readState(level, name);
    if (!state) throw new SkillError("not-installed", `${name} is not installed at ${level}`);
    const v = version ?? state.active;
    const rec = state.versions[v];
    if (!rec) throw new SkillError("not-installed", `${name}@${v} is not installed at ${level}`);
    const files = await readSkillFiles(join(this.nameDir(level, name), v), this.limits);
    const mode: CodecMode = level === "quarantine" || level === "personal" ? "lenient" : "strict";
    const skill = loadSkillFromFiles(files, { mode });
    if (skill.contentHash !== rec.contentHash) {
      throw new SkillError("tampered-at-rest", `${level}/${name}@${v} changed on disk`);
    }
    if (skill.manifest.name !== name || skill.manifest.version !== v) {
      throw new SkillError("tampered-at-rest", `${level}/${name}@${v} manifest does not match`);
    }
    if (this.revocations.find(name, v, skill.contentHash)) {
      throw new SkillError("revoked", `${name}@${v} is revoked`, { reason: "revoked" });
    }
    const sigFile = files.find((f) => f.path === SIGNATURE_FILE);
    const signature = sigFile
      ? parseSignatureFile(decodeUtf8(sigFile.bytes, SIGNATURE_FILE))
      : undefined;
    // Signed levels are verified again on every open, not just at install: editing both the
    // files and state.json to agree still fails without the signing key, and a key revoked
    // after install stops its skills from loading.
    if (SIGNATURE_REQUIRED_LEVELS.includes(level)) {
      const res = verifySkill({
        manifest: skill.manifest,
        contentHash: skill.contentHash,
        signature,
        keyring: this.opts.keyring,
        level,
        revocations: this.revocations,
      });
      if (!res.ok) {
        throw new SkillError(
          res.reason === "revoked" || res.reason === "key-revoked"
            ? "revoked"
            : res.reason === "missing-signature"
              ? "signature-required"
              : "signature-invalid",
          `${name}@${v} at ${level}: ${res.message}`,
          { reason: res.reason },
        );
      }
    }
    return { ...skill, level, signature };
  }

  /**
   * Move a skill to a higher level. The skill is re-checked against the target level (strict
   * manifest, target scan policy, signature for team and above). `signature` attaches a
   * SKILL.sig.json made by the key holder out of band; it replaces any existing one.
   */
  async promote(
    name: string,
    from: SkillLevel,
    to: SkillLevel,
    opts: { version?: string; signature?: SkillSignature } = {},
  ): Promise<InstallResult> {
    if (levelRank(to) <= levelRank(from)) {
      throw new SkillError("bad-level-change", `promote must go up: ${from} -> ${to}`);
    }
    return this.relevel(name, from, to, opts);
  }

  /** Move a skill to a lower level (for example back to quarantine after an incident). */
  async demote(
    name: string,
    from: SkillLevel,
    to: SkillLevel,
    opts: { version?: string } = {},
  ): Promise<InstallResult> {
    if (levelRank(to) >= levelRank(from)) {
      throw new SkillError("bad-level-change", `demote must go down: ${from} -> ${to}`);
    }
    return this.relevel(name, from, to, opts);
  }

  private async relevel(
    name: string,
    from: SkillLevel,
    to: SkillLevel,
    opts: { version?: string; signature?: SkillSignature },
  ): Promise<InstallResult> {
    const src = await this.open(name, from, opts.version);
    let files = src.files;
    if (opts.signature) {
      files = files.filter((f) => f.path !== SIGNATURE_FILE);
      files.push({
        path: SIGNATURE_FILE,
        bytes: new TextEncoder().encode(serializeSignature(opts.signature)),
      });
    }
    const result = await this.installFiles(files, to, {});
    await this.remove(name, from, src.manifest.version);
    return result;
  }

  /**
   * Remove one installed version. The active version moves to the newest remaining. The
   * downgrade floor is not touched except to catch up: removing never lets an older release back in.
   */
  async remove(name: string, level: SkillLevel, version: string): Promise<void> {
    const state = await this.readState(level, name);
    if (!state?.versions[version]) {
      throw new SkillError("not-installed", `${name}@${version} is not installed at ${level}`);
    }
    // Last chance to record what this level held: removing its final version deletes the state
    // record, and with it the only history a registry from before floors existed has. Done first,
    // so a floor that cannot be written or trusted stops the removal instead of losing history.
    await this.floors.raise(name, semver.rsort(Object.keys(state.versions))[0] as string);
    const versions = { ...state.versions };
    delete versions[version];
    const left = semver.rsort(Object.keys(versions));
    if (left.length === 0) {
      await rm(this.nameDir(level, name), { recursive: true, force: true });
      return;
    }
    const keepActive = state.active !== version;
    await this.writeState(level, name, {
      active: keepActive ? state.active : (left[0] as string),
      pinned: keepActive ? state.pinned : false,
      versions,
    });
    await rm(join(this.nameDir(level, name), version), { recursive: true, force: true });
  }

  /** Pin the active version; later installs do not move it until `unpin`. */
  async pin(name: string, level: SkillLevel, version: string): Promise<void> {
    const state = await this.readState(level, name);
    if (!state?.versions[version]) {
      throw new SkillError("not-installed", `${name}@${version} is not installed at ${level}`);
    }
    await this.writeState(level, name, { ...state, active: version, pinned: true });
  }

  /** Unpin; the active version becomes the newest installed. */
  async unpin(name: string, level: SkillLevel): Promise<void> {
    const state = await this.readState(level, name);
    if (!state) throw new SkillError("not-installed", `${name} is not installed at ${level}`);
    const newest = semver.rsort(Object.keys(state.versions))[0] as string;
    await this.writeState(level, name, { ...state, active: newest, pinned: false });
  }

  /**
   * Roll back to the newest installed version older than the active one (or `toVersion`), and
   * pin it so the next install does not silently roll forward again.
   *
   * This is the only sanctioned way to run an older release, and it only chooses among versions
   * still installed at this level. It never lowers the downgrade floor, so afterwards installing
   * anything below the floor is still refused, and a release that was removed or demoted cannot
   * come back through here or through `install`: it has to ship again under a higher version.
   */
  async rollback(name: string, level: SkillLevel, toVersion?: string): Promise<string> {
    const state = await this.readState(level, name);
    if (!state) throw new SkillError("not-installed", `${name} is not installed at ${level}`);
    const target =
      toVersion ??
      semver.rsort(Object.keys(state.versions)).find((v) => semver.lt(v, state.active));
    if (!target || !state.versions[target]) {
      throw new SkillError("not-installed", `no version of ${name} to roll back to at ${level}`);
    }
    if (!semver.lt(target, state.active)) {
      throw new SkillError("bad-level-change", `rollback target ${target} is not older`);
    }
    await this.writeState(level, name, { ...state, active: target, pinned: true });
    return target;
  }

  /** Every installed name at the given levels, with its state or the code of what is wrong. */
  private async entries(
    levels: readonly SkillLevel[],
  ): Promise<{ name: string; level: SkillLevel; state?: NameState; error?: SkillError }[]> {
    const out: { name: string; level: SkillLevel; state?: NameState; error?: SkillError }[] = [];
    for (const level of levels) {
      const names = await readdir(join(this.opts.root, level)).catch(() => [] as string[]);
      for (const name of names.sort()) {
        // Anything that is not a valid skill name cannot be an installed skill; ignore it.
        if (!SkillName.safeParse(name).success) continue;
        try {
          const state = await this.readState(level, name);
          if (state) out.push({ name, level, state });
        } catch (e) {
          if (!(e instanceof SkillError)) throw e;
          out.push({ name, level, error: e });
        }
      }
    }
    return out;
  }

  /** Installed skills, one entry per name and level. Throws if any state record is corrupt. */
  async list(level?: SkillLevel): Promise<RegistryEntry[]> {
    const out: RegistryEntry[] = [];
    for (const { name, level: l, state, error } of await this.entries(
      level ? [level] : LEVEL_ORDER,
    )) {
      if (error) throw error;
      if (!state) continue;
      out.push({
        name,
        level: l,
        active: state.active,
        pinned: state.pinned,
        versions: semver.sort(Object.keys(state.versions)),
      });
    }
    return out;
  }

  /**
   * Every active skill, opened and verified (hash, revocation, signature for signed levels).
   * A skill that fails verification, or whose state record is corrupt, is left out of
   * `summaries` and reported in `skipped`, so a tampered or revoked skill is never offered to
   * an agent, and one bad skill does not hide the rest.
   */
  async inspect(levels: readonly SkillLevel[] = LEVEL_ORDER): Promise<RegistryInspection> {
    const summaries: SkillSummary[] = [];
    const skipped: RegistryInspection["skipped"] = [];
    for (const e of await this.entries(levels)) {
      if (!e.state) {
        skipped.push({
          name: e.name,
          level: e.level,
          version: "unknown",
          code: e.error?.code ?? "",
        });
        continue;
      }
      try {
        const skill = await this.open(e.name, e.level, e.state.active);
        const { manifest } = skill;
        summaries.push({
          name: manifest.name,
          description: manifest.description,
          level: e.level,
          version: manifest.version,
          contentHash: skill.contentHash,
          taskTypes: manifest.taskTypes,
          requires: manifest.requires,
        });
      } catch (err) {
        if (!(err instanceof SkillError)) throw err;
        skipped.push({ name: e.name, level: e.level, version: e.state.active, code: err.code });
      }
    }
    return { summaries, skipped };
  }

  /** Summaries of the active skills that verify (progressive disclosure: no bodies). */
  async summaries(levels: readonly SkillLevel[] = LEVEL_ORDER): Promise<SkillSummary[]> {
    return (await this.inspect(levels)).summaries;
  }
}
