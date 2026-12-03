/** `hades packs list`: the department packs the loader accepts, and what each adds to the company. */
import { Keyring, SkillRegistry } from "@hades/skills";
import { argc, type CommandSpec, type Outcome } from "../command";
import { CliError, ExitCode } from "../exit";
import { table } from "../render";
import { loadPackSet } from "../packs";

export const packsCommand: CommandSpec = {
  name: "packs",
  summary: "list the department packs: the roles, SOPs and skills each adds",
  usage: ["packs list"],
  subcommands: ["list"],
  defaultSub: "list",
  async run(inv): Promise<Outcome> {
    argc(inv, 0, 0, "no arguments");
    const { ctx, paths } = inv;
    // Read and checked by the loader, exactly as `run` does at startup: a pack it refuses is an
    // error here too, never a row that is quietly left out.
    const set = await loadPackSet(ctx);
    if (set.packs.length === 0) {
      throw new CliError(
        ExitCode.failure,
        "there are no department packs to list",
        set.absent ?? `Nothing was found under ${set.root}.`,
      );
    }
    // Which skills are installed in this home, and at what level. Nothing is installed by looking.
    const installed = new Map<string, string>();
    let readable = true;
    try {
      const registry = new SkillRegistry({ root: paths.skillsDir, keyring: new Keyring() });
      for (const e of await registry.list()) installed.set(e.name, e.level);
    } catch {
      readable = false; // a damaged skills folder is `skills list`'s to report; here it just means "unknown"
    }
    const rows = set.packs.map((p) => ({
      id: p.manifest.id,
      department: p.manifest.department,
      version: p.manifest.version,
      license: p.manifest.license,
      description: p.manifest.description,
      roles: p.roles.map((r) => r.id),
      sops: p.sops.map((s) => ({ id: s.id, schedule: s.schedule ?? null })),
      skills: p.skills.map((s) => ({
        name: s.skill.manifest.name,
        version: s.skill.manifest.version,
        // null: not installed in this home (a `run` installs them, in quarantine)
        level: installed.get(s.skill.manifest.name) ?? null,
      })),
    }));
    const text = [
      table(
        ["pack", "department", "version", "roles", "SOPs", "skills (installed)"],
        rows.map((r) => [
          r.id,
          r.department,
          r.version,
          r.roles.join(", ") || "-",
          r.sops.map((s) => s.id).join(", ") || "-",
          `${r.skills.length} (${r.skills.filter((s) => s.level !== null).length})`,
        ]),
      ),
      `${rows.length} pack(s) from ${set.root}. Skills install in quarantine (no tools, no network) when a run starts; promoting one needs a signature no agent holds.`,
      readable ? "" : "The skills folder could not be read, so installed counts are unknown.",
    ]
      .filter(Boolean)
      .join("\n");
    return { data: { root: set.root, skillsReadable: readable, packs: rows }, text };
  },
};
