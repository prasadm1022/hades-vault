/**
 * The token ceiling: the grant layer vaultd itself adds to every `tokens/issue` that arrives over
 * the runtime listener, so no caller can ask for more than the operator allowed (finding F1).
 *
 * Tokens are intersections of layers, and intersection only narrows. The caller supplies its
 * layers; the ceiling is one more layer it cannot see or remove, built here from two things only
 * the operator sets in vaultd:
 *
 * - which tools a token may ever name. Default: every tool the catalog knows, by exact name, read
 *   when the token is issued so a tool registered later is included.
 * - which reserved classes a token may carry. Default: none. `allowReservedClasses` is the only
 *   way a token can hold `money`, `trading`, `credential`, `cloud-resource`, `publish` or
 *   `irreversible`; without it a run can still read, write locally and write externally (with a
 *   policy receipt), but it can never even ask a human for a reserved action.
 */
import { ActionClass, isReserved, type Grant } from "@hades/schemas";
import type { ToolCatalog } from "./catalog";
import { GrantError } from "./errors";
import { normaliseRoot, parseToolPattern } from "./grants";

export interface TokenCeilingOptions {
  /** Tool names or patterns (`fs.*`, `git`, `*`) a token may hold. Default: the catalog's tools. */
  tools?: string[];
  /** Reserved classes a token may hold. Default none. Only the operator sets this. */
  allowReservedClasses?: readonly ActionClass[];
}

/** Rejects a configuration that is a typo rather than a policy (fails at wiring, not at issue). */
export function checkCeilingOptions(o: TokenCeilingOptions = {}): void {
  for (const t of o.tools ?? []) parseToolPattern(t); // GrantError for an unsupported pattern
  for (const c of o.allowReservedClasses ?? []) {
    if (!ActionClass.safeParse(c).success || !isReserved(c)) {
      throw new GrantError("allowReservedClasses may only list reserved classes");
    }
  }
}

/** The ceiling as a grant layer. Unconstrained: roots and hosts come from the operator's own layer. */
export function ceilingGrants(catalog: ToolCatalog, o: TokenCeilingOptions = {}): Grant[] {
  checkCeilingOptions(o);
  const reserved = new Set(o.allowReservedClasses ?? []);
  const classes = ActionClass.options.filter((c) => !isReserved(c) || reserved.has(c));
  return [...new Set(o.tools ?? catalog.names())].map((tool) => ({
    tool,
    classes: [...classes],
    constraints: {},
  }));
}

/**
 * Why the operator's own ceiling (the grant layer vaultd adds to every token, unreachable from the
 * runtime) does not pin the file tools to roots, or undefined when it does (finding F12).
 *
 * Without a rooted ceiling a token's file roots are whatever its caller asked for, and a caller that
 * asks for none gets none: every path the vaultd user can reach. So vaultd will not start that way.
 * Every grant of the ceiling must carry `roots`, because a grant without them is a hole for the
 * tools it names. An empty list is allowed and means no file access at all (it fails closed). A
 * root that is the filesystem root itself is refused: it is a way of saying "everywhere".
 */
export function rootedCeilingProblem(ceiling: readonly Grant[] | undefined): string | undefined {
  if (ceiling === undefined || ceiling.length === 0) return "there is no operator ceiling";
  for (const g of ceiling) {
    const roots: unknown = g.constraints?.roots;
    if (!Array.isArray(roots)) return "a ceiling grant sets no filesystem roots";
    for (const r of roots) {
      let n: string;
      try {
        n = normaliseRoot(r as string);
      } catch {
        return "a ceiling root is not a valid absolute path";
      }
      if (/^([A-Z]:)?\/$/.test(n)) return "a ceiling root is the filesystem root itself";
    }
  }
  return undefined;
}

/** Throws a start-up error (the text begins `vaultd:`, which the CLI shows as is) unless rooted. */
export function requireRootedCeiling(ceiling: readonly Grant[] | undefined): void {
  const problem = rootedCeilingProblem(ceiling);
  if (problem) {
    throw new GrantError(
      `vaultd: refusing to start: ${problem}. Set the operator ceiling with filesystem roots on ` +
        "every grant (an empty list means no file access)",
    );
  }
}

/**
 * The usual operator ceiling: every tool, every class that is not reserved, the file tools held to
 * `roots` (absolute paths). A reserved class passes this layer only if it is listed in
 * `allowReservedClasses`, and it still needs the same entry in `tokenCeiling`: both layers must
 * say yes, so listing it here alone grants nothing.
 */
export function workspaceCeiling(
  roots: readonly string[],
  o: { allowReservedClasses?: readonly ActionClass[] } = {},
): Grant[] {
  checkCeilingOptions({ allowReservedClasses: o.allowReservedClasses ?? [] });
  const reserved = new Set(o.allowReservedClasses ?? []);
  return [
    {
      tool: "*",
      classes: ActionClass.options.filter((c) => !isReserved(c) || reserved.has(c)),
      constraints: { roots: [...roots] },
    },
  ];
}
