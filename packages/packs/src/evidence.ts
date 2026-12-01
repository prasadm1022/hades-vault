import {
  DEPARTMENTS,
  SOP_STAGES,
  rosterOf,
  stageGates,
  type EvidenceKind,
  type SopDefinition,
} from "@hades/org";
import type { Grant } from "@hades/schemas";

/**
 * Can the evidence a stage asks for actually be produced? A gate nobody can meet would stall every
 * ticket on that task type until it escalated, so the loader refuses such a SOP when it loads.
 * The mapping from evidence kind to tool family is a heuristic written down here, not a proof: it
 * says which hands could plausibly produce each kind, so a definition cannot demand something the
 * department has no tool for.
 */
const hasTool = (grants: readonly Grant[], prefix: string, cls?: Grant["classes"][number]) =>
  grants.some(
    (g) =>
      (g.tool === "*" || g.tool === prefix || g.tool.startsWith(`${prefix}.`)) &&
      (cls === undefined || g.classes.includes(cls)),
  );

/**
 * Kinds these hands can produce. `approval` is never one of them: the engine drops it from an
 * agent's report and counts only the report's own evidence toward a gate, so a requirement that can
 * only be met by an approval could never be met. A card still guards every reserved action at the
 * gateway; it just cannot be a SOP gate.
 */
export function producibleKinds(grants: readonly Grant[]): Set<EvidenceKind> {
  const kinds = new Set<EvidenceKind>(["report", "log"]);
  if (hasTool(grants, "fs", "write-local") || hasTool(grants, "git", "write-local")) {
    kinds.add("diff");
  }
  // A test run is any deterministic check: a test command, a data check or an audit check. The
  // ledger's close checks and the paper engine's replay, risk-gate and reconciliation checks are
  // the same kind of thing. Without them Finance and Treasury (whose built-in verify gate is a
  // test run and whose hands have no exec, data or audit tool) could not load a single SOP.
  if (
    hasTool(grants, "exec") ||
    hasTool(grants, "data") ||
    hasTool(grants, "audit") ||
    hasTool(grants, "ledger") ||
    hasTool(grants, "paper")
  ) {
    kinds.add("test-run");
  }
  if (hasTool(grants, "scan")) kinds.add("scan");
  // A citation is checked against saved sources, so reading files is enough to verify one.
  if (hasTool(grants, "net.fetch") || hasTool(grants, "fs") || hasTool(grants, "docs")) {
    kinds.add("citation");
  }
  return kinds;
}

/**
 * Problems with a SOP definition beyond its schema: stage roles outside the department's roster,
 * and gates (built-in plus the pack's) that no hands in the department, or no preferred role in the
 * pack, could meet. `roles` are the pack's own templates, used for the stricter per-role check.
 */
export function sopProblems(
  def: SopDefinition,
  roles: ReadonlyMap<string, readonly Grant[]> = new Map(),
): string[] {
  const out: string[] = [];
  const dept = def.department;
  const roster = rosterOf(dept);
  const anyone = producibleKinds(DEPARTMENTS[dept].ceiling);
  for (const stage of SOP_STAGES) {
    const spec = def.stages[stage];
    for (const r of spec?.roles ?? []) {
      if (!roster.includes(r)) out.push(`${stage}: role ${r} is not in the ${dept} roster`);
    }
    // Only roles whose hands we can see in this pack are checked individually.
    const known = (spec?.roles ?? []).filter((r) => roles.has(r));
    const gates = stageGates(stage, dept, spec?.requires ?? []);
    gates.forEach((anyOf, i) => {
      if (!anyOf.some((k) => anyone.has(k))) {
        out.push(`${stage}: requirement ${anyOf.join("|")} cannot be produced in ${dept}`);
        return;
      }
      if (known.length === 0) return;
      const byRole = known.some((r) =>
        anyOf.some((k) => producibleKinds(roles.get(r) ?? []).has(k)),
      );
      // The built-in gate (index 0) may be met by the lead or the team, not only a preferred role.
      if (!byRole && i >= stageGates(stage, dept).length) {
        out.push(`${stage}: none of ${known.join(", ")} can produce ${anyOf.join("|")}`);
      }
    });
  }
  return out;
}
