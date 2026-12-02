/**
 * The site-terms gate for runs: a skill that declares scraping may read a host only when a person
 * recorded a review of that host's terms. The register is a file people write
 * (`<home>/site-terms.json`, a list of `TermsEntry`); the gate is `ScrapeGate` from `@hades/packs`;
 * the runtime only offers the hook (`scrapePreflight`) and holds no policy. Every decision for a
 * scraping skill is audited through vaultd, and a decision that cannot be recorded is a refusal.
 *
 * Which skills are in use is found by task type: the installed, verified skills that cover the
 * ticket's task type (a skill that fails verification is not offered, so it is not here either).
 * A fetch or browser call by a run with no scraping skill is not touched.
 */
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { ScrapeGate, TermsRegister } from "@hades/packs";
import type { ScrapePreflight } from "@hades/runtime";
import type { AuditPort } from "@hades/schemas";
import { Keyring, SkillRegistry } from "@hades/skills";
import type { Paths } from "./config";
import { CliError, ExitCode } from "./exit";
import { clean } from "./io";

/** The part of a skill the gate needs. A `SkillSummary` from the skills registry fits. */
export interface SkillInUse {
  name: string;
  /** Task types the skill covers (`<department>.<task>`, or `*`). */
  taskTypes: readonly string[];
  requires: { tools: readonly string[] };
}

const MAX_TERMS_BYTES = 4 * 1024 * 1024;

/**
 * Reads the reviewed register. No file means an empty register, which refuses every scraping
 * skill. A file that is there but wrong is an error, not an empty register: a reviewed list that
 * is silently ignored would hide that a person's review has no effect.
 */
export function loadTermsRegister(file: string): TermsRegister {
  if (!existsSync(file)) return new TermsRegister();
  const st = lstatSync(file);
  if (!st.isFile() || st.size > MAX_TERMS_BYTES) {
    throw new CliError(
      ExitCode.failure,
      "the site-terms file is not a regular file, or is too large",
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new CliError(ExitCode.failure, "the site-terms file is not valid JSON");
  }
  try {
    return TermsRegister.from(raw);
  } catch (e) {
    throw new CliError(
      ExitCode.failure,
      `the site-terms file is refused: ${clean(e instanceof Error ? e.message : "invalid").slice(0, 200)}`,
      "Fix the entry, or remove the file: an empty register refuses every scraping skill.",
    );
  }
}

export const skillsForTask = (
  skills: readonly SkillInUse[],
  taskType: string,
): readonly SkillInUse[] =>
  skills.filter((s) => s.taskTypes.includes(taskType) || s.taskTypes.includes("*"));

/** The installed skills that verify. No public key is trusted here, as in `hades skills list`. */
export async function installedSkills(paths: Pick<Paths, "skillsDir">): Promise<SkillInUse[]> {
  if (!existsSync(paths.skillsDir)) return [];
  return new SkillRegistry({ root: paths.skillsDir, keyring: new Keyring() }).summaries();
}

export interface ScrapeGuardOptions {
  paths: Pick<Paths, "siteTerms" | "skillsDir">;
  /** vaultd's audit port: refusals and allows for scraping skills are written here. */
  audit: AuditPort;
  now: () => Date;
  /** Default: the installed, verified skills. */
  skills?: () => readonly SkillInUse[] | Promise<readonly SkillInUse[]>;
  /** A review older than this is stale. Default 365. */
  maxAgeDays?: number;
}

/** Builds the preflight `buildRunner` hands to the agent loop. Throws on a bad register file. */
export async function openScrapeGuard(o: ScrapeGuardOptions): Promise<ScrapePreflight> {
  const gate = new ScrapeGate({
    register: loadTermsRegister(o.paths.siteTerms),
    audit: o.audit,
    clock: { now: o.now },
    ...(o.maxAgeDays !== undefined ? { maxAgeDays: o.maxAgeDays } : {}),
  });
  let skills: readonly SkillInUse[] | undefined;
  try {
    skills = await (o.skills ?? (() => installedSkills(o.paths)))();
  } catch {
    // Fail closed: without knowing which skills a run uses, scraping cannot be ruled out.
    skills = undefined;
  }
  return async (host, ctx) => {
    if (!skills) {
      return {
        deny: true,
        reason: "the installed skills could not be read, so scraping cannot be ruled out",
      };
    }
    for (const skill of skillsForTask(skills, ctx.taskType)) {
      const d = await gate.check(host, skill);
      if (!d.allowed) {
        const shown = host === "" ? "a page with no readable host" : clean(host).slice(0, 80);
        return { deny: true, reason: `${skill.name} may not scrape ${shown}: ${d.reason}` };
      }
    }
    return { allow: true };
  };
}
