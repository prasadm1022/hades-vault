import { DEPARTMENTS, hostCovers, rootCovers, toolCovers } from "@hades/org";
import { isReserved, type DepartmentId, type Grant, type SkillRequires } from "@hades/schemas";

/**
 * Pack data may only ask for hands the department can give. Permissions only narrow (invariant 2):
 * org and vaultd intersect every layer anyway, so a grant above the ceiling would be silently cut
 * at hire time. The loader refuses it up front instead, so a pack never promises what it cannot get.
 */

/** Same syntax vaultd accepts: an exact tool name or a `prefix.*` glob. A bare `*` is never allowed. */
const TOOL_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*(?:\.\*)?$/;
export const isToolPattern = (t: string): boolean => t.length <= 128 && TOOL_RE.test(t);

/**
 * Words that mean a tool decides something that belongs to the user or to the trust kernel. No role
 * or skill in a pack may hold such a tool: approving, signing, overriding, granting or widening
 * hands, handling secrets or receipts, and hiring or retiring (org applies those rules itself).
 */
export const FORBIDDEN_TOOL_WORDS: readonly string[] = [
  "approve",
  "approval",
  "approvals",
  "grant",
  "grants",
  "widen",
  "override",
  "sign",
  "signoff",
  "unlock",
  "stepup",
  "secret",
  "secrets",
  "credential",
  "credentials",
  "token",
  "tokens",
  "keystore",
  "receipt",
  "receipts",
  "hire",
  "retire",
];

export function forbiddenToolWord(tool: string): string | undefined {
  return tool
    .toLowerCase()
    .split(/[.\-_*]/)
    .find((w) => FORBIDDEN_TOOL_WORDS.includes(w));
}

type Constraints = NonNullable<Grant["constraints"]>;

export interface Violation {
  code: "above-ceiling" | "forbidden-tool";
  message: string;
}
const above = (message: string): Violation => ({ code: "above-ceiling", message });
const forbidden = (message: string): Violation => ({ code: "forbidden-tool", message });

/** Is `c` no wider than `cap`? An absent limit on the ceiling is no limit; an absent one on `c` is wider. */
function constraintsWithin(c: Constraints, cap: Constraints): boolean {
  if (cap.roots !== undefined) {
    if (!c.roots || !c.roots.every((r) => cap.roots?.some((o) => rootCovers(o, r)))) return false;
  }
  if (cap.hosts !== undefined) {
    if (!c.hosts || !c.hosts.every((h) => cap.hosts?.some((o) => hostCovers(o, h)))) return false;
  }
  if (cap.maxCallsPerRun !== undefined) {
    if (c.maxCallsPerRun === undefined || c.maxCallsPerRun > cap.maxCallsPerRun) return false;
  }
  return true;
}

/**
 * Why a grant is not allowed for a department, or undefined when it is. Each class is checked on
 * its own, so a grant is only as wide as the ceiling grants that cover that exact tool and class.
 */
export function grantViolation(grant: Grant, department: DepartmentId): Violation | undefined {
  const dept = DEPARTMENTS[department];
  if (!isToolPattern(grant.tool)) return forbidden(`tool pattern "${grant.tool}" is not valid`);
  const word = forbiddenToolWord(grant.tool);
  if (word) {
    return forbidden(`tool "${grant.tool}" decides something the user or vaultd owns ("${word}")`);
  }
  const c = grant.constraints ?? {};
  for (const cls of grant.classes) {
    if (isReserved(cls) && !dept.approvalRequired.includes(cls)) {
      return above(`reserved class ${cls} on ${grant.tool} is not allowed in ${dept.title}`);
    }
    const covering = dept.ceiling.filter(
      (cg) => toolCovers(cg.tool, grant.tool) && cg.classes.includes(cls),
    );
    if (covering.length === 0) {
      return above(`${grant.tool} [${cls}] is above the ${dept.title} ceiling`);
    }
    if (!covering.some((cg) => constraintsWithin(c, cg.constraints ?? {}))) {
      return above(`${grant.tool} [${cls}] has wider constraints than the ${dept.title} ceiling`);
    }
  }
  return undefined;
}

/**
 * Why a skill's `requires` is not allowed for a department. The grant layer gives every listed tool
 * every declared class and the ceiling then narrows each tool, so what matters is that each tool
 * keeps at least one declared class, every declared class is usable by some tool, and no reserved
 * class is declared where the department has none. Hosts must be exact names or `*.suffix`, and a
 * skill that asks for the network must name hosts: the egress broker allows nothing from a grant
 * without a host list, so such a skill could not work.
 */
export function requiresViolation(
  requires: SkillRequires,
  department: DepartmentId,
): Violation | undefined {
  const dept = DEPARTMENTS[department];
  const declared = requires.classes.length ? requires.classes : (["read"] as const);
  for (const cls of declared) {
    if (isReserved(cls) && !dept.approvalRequired.includes(cls)) {
      return above(`reserved class ${cls} is not allowed in ${dept.title}`);
    }
  }
  const usable = new Set<string>();
  for (const tool of requires.tools) {
    if (!isToolPattern(tool)) return forbidden(`tool pattern "${tool}" is not valid`);
    const word = forbiddenToolWord(tool);
    if (word)
      return forbidden(`tool "${tool}" decides something the user or vaultd owns ("${word}")`);
    const allowed = new Set(
      dept.ceiling.filter((cg) => toolCovers(cg.tool, tool)).flatMap((cg) => cg.classes),
    );
    const kept = declared.filter((c) => allowed.has(c));
    if (kept.length === 0) return above(`${tool} is above the ${dept.title} ceiling`);
    for (const c of kept) usable.add(c);
  }
  if (requires.tools.length > 0) {
    const unused = declared.find((c) => !usable.has(c));
    if (unused)
      return above(`class ${unused} is above the ${dept.title} ceiling for every tool listed`);
  }
  for (const h of requires.hosts) {
    if (!/^(?:\*\.)?[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(h) || h === "*") {
      return forbidden(`host "${h}" must be an exact name or *.suffix`);
    }
  }
  if (requires.tools.some((t) => t === "net.fetch") && requires.hosts.length === 0) {
    return forbidden("net.fetch without hosts is dropped by the egress broker; declare the hosts");
  }
  return undefined;
}
