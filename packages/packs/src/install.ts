import { SopRegistry, type RoleRegistry } from "@hades/org";
import type { SkillLevel } from "@hades/schemas";
import { contentHashOfDir, type SkillRegistry } from "@hades/skills";
import { fail } from "./errors";
import { assertPacksConsistent, type LoadedPack } from "./loader";

export interface InstallTargets {
  roles: RoleRegistry;
  definitions: SopRegistry;
  /** Where skills go. Leave out to install roles and SOPs only. */
  skills?: SkillRegistry;
}

export interface InstallOptions {
  /**
   * Level the skills are installed at. Default `quarantine`: a pack ships unsigned, because the
   * org signing key is held by the security lead and never by an agent, and quarantined skills get
   * no tools and no network. Team and above need a `SKILL.sig.json` beside each skill, made by
   * the key holder after review; without it the registry refuses the install.
   */
  level?: SkillLevel;
}

export interface InstallReport {
  packs: string[];
  roles: string[];
  sops: string[];
  skills: {
    name: string;
    version: string;
    level: SkillLevel;
    contentHash: string;
    unchanged: boolean;
  }[];
}

/**
 * Register what packs provide. Checks come first and nothing is registered if one fails:
 * ids are unique across the set, a role may not move to another department, and no SOP may claim
 * a task type that another definition already holds. Skills go in next (the only step that can
 * still fail; re-running is safe because the same content is a no-op) and roles and SOPs, which
 * cannot fail after the checks, are registered last.
 *
 * Pack data is re-read from disk for skills, and a skill whose bytes changed since `loadPack`
 * is refused, because the checks in the loader were made on the bytes it read.
 */
export async function installPacks(
  packs: readonly LoadedPack[],
  targets: InstallTargets,
  opts: InstallOptions = {},
): Promise<InstallReport> {
  const level: SkillLevel = opts.level ?? "quarantine";
  assertPacksConsistent(packs);

  for (const r of packs.flatMap((p) => p.roles)) {
    const existing = targets.roles.get(r.id);
    if (existing && existing.department !== r.department) {
      fail(
        "duplicate",
        `role ${r.id} already exists in ${existing.department}, not ${r.department}`,
      );
    }
  }
  // Same-id SOPs replace the old one; the rest must not clash with anything already registered.
  const incoming = packs.flatMap((p) => p.sops);
  const ids = new Set(incoming.map((d) => d.id));
  try {
    new SopRegistry([...targets.definitions.list().filter((d) => !ids.has(d.id)), ...incoming]);
  } catch (e) {
    fail("duplicate", e instanceof Error ? e.message : "SOP task types clash");
  }

  const skills: InstallReport["skills"] = [];
  if (targets.skills) {
    for (const p of packs) {
      for (const s of p.skills) {
        const { name, version } = s.skill.manifest;
        if ((await contentHashOfDir(s.dir)) !== s.skill.contentHash) {
          fail(
            "changed-since-load",
            `skill ${name} changed on disk after it was loaded`,
            p.manifest.id,
          );
        }
        const res = await targets.skills.install(s.dir, level);
        if (res.contentHash !== s.skill.contentHash) {
          // Changed between the hash check and the install: take it back out.
          await targets.skills.remove(name, level, version);
          fail("changed-since-load", `skill ${name} changed during install`, p.manifest.id);
        }
        skills.push({
          name,
          version,
          level,
          contentHash: res.contentHash,
          unchanged: res.unchanged,
        });
      }
    }
  }

  for (const p of packs) {
    for (const r of p.roles) {
      // Only ever set the flag: a pack cannot take away a role's generic status from the built-ins.
      targets.roles.register(r, p.manifest.genericRoles.includes(r.id) ? { generic: true } : {});
    }
    for (const d of p.sops) targets.definitions.register(d);
  }
  return {
    packs: packs.map((p) => p.manifest.id),
    roles: packs.flatMap((p) => p.roles.map((r) => r.id)),
    sops: incoming.map((d) => d.id),
    skills,
  };
}
