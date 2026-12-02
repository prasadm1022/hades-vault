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
import { parseToolPattern } from "./grants";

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
