/**
 * The department packs, installed into the company the CLI builds.
 *
 * A pack is data from outside the core, so everything goes through `@hades/packs`: `loadAllPacks`
 * validates every file (ceilings, scanner, licences, evidence a department can produce) and
 * `installPacks` registers roles with org's `RoleRegistry`, SOPs with its `SopRegistry` and skills
 * with the skills registry in the home, in quarantine (no tools, no network until a person signs
 * and promotes them: no signing key is held here). A pack that fails any check stops the command
 * with the loader's own message; nothing is skipped, and nothing is half installed.
 *
 * The built-in roles stay: packs are registered on top of them, and a role a pack does not
 * provide is still the built-in one. A pack role with a built-in's id replaces it, as org's
 * registry always has.
 */
import { statSync } from "node:fs";
import { RoleRegistry, SopRegistry } from "@hades/org";
import {
  PACKS_ROOT,
  PackError,
  installPacks,
  loadAllPacks,
  type InstallReport,
  type LoadedPack,
} from "@hades/packs";
import { Keyring, SkillRegistry } from "@hades/skills";
import type { Paths } from "./config";
import type { CliContext } from "./context";
import { CliError, ExitCode } from "./exit";
import { clean } from "./io";

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** A refusal from the pack loader or installer, as the person sees it. Other errors pass through. */
function refused(e: unknown, root: string): unknown {
  if (!(e instanceof PackError)) return e;
  return new CliError(
    ExitCode.failure,
    `a department pack is refused (${e.code}): ${clean(e.message).slice(0, 300)}`,
    `Nothing was started. Fix or remove the pack under ${root}, then run it again.`,
  );
}

export interface PackSet {
  packs: readonly LoadedPack[];
  root: string;
  /** Why there are none, when that is not a refusal: there is no packs directory here. */
  absent?: string;
}

/** Every pack under `ctx.packsRoot` (default: the ones that ship here), checked by the loader. */
export async function loadPackSet(ctx: Pick<CliContext, "packsRoot">): Promise<PackSet> {
  const root = ctx.packsRoot ?? PACKS_ROOT;
  // A bundled hades.mjs has no packs directory beside it: that is "no packs", not a bad pack.
  if (!isDir(root)) {
    return {
      packs: [],
      root,
      absent: "there is no packs directory beside this program, so only the built-in roles exist",
    };
  }
  try {
    return { packs: await loadAllPacks(root), root };
  } catch (e) {
    throw refused(e, root);
  }
}

export interface CompanyKit {
  /** The built-in roles (or the context's own), with the packs' roles on top. */
  roles: RoleRegistry;
  /** The packs' SOP definitions: which one a ticket runs under is decided by its task type. */
  definitions: SopRegistry;
  installed?: InstallReport;
  /** One line for a person when no pack could be installed. */
  note?: string;
}

/**
 * Loads the packs and installs them. With `skills`, the packs' skills go into `<home>/skills` in
 * quarantine as well (idempotent: the same bytes are a no-op); without, only roles and SOPs are
 * registered, which is all a command that only applies decisions needs.
 */
export async function buildKit(
  ctx: Pick<CliContext, "makeRoles" | "packsRoot">,
  paths: Pick<Paths, "skillsDir">,
  o: { skills: boolean },
): Promise<CompanyKit> {
  const roles = ctx.makeRoles?.() ?? new RoleRegistry();
  const definitions = new SopRegistry();
  // A context with its own roles has its own company (the demo, tests): no packs unless it names a directory.
  if (ctx.makeRoles && !ctx.packsRoot) return { roles, definitions };
  const set = await loadPackSet(ctx);
  if (set.packs.length === 0) {
    return { roles, definitions, ...(set.absent ? { note: set.absent } : {}) };
  }
  try {
    const installed = await installPacks(
      set.packs,
      {
        roles,
        definitions,
        ...(o.skills
          ? { skills: new SkillRegistry({ root: paths.skillsDir, keyring: new Keyring() }) }
          : {}),
      },
      { level: "quarantine" },
    );
    return { roles, definitions, installed };
  } catch (e) {
    throw refused(e, set.root);
  }
}
