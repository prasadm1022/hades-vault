import type { DepartmentId } from "@hades/schemas";
import { BudgetManager } from "./budget";
import { OrgCards } from "./cards";
import { ConflictResolver } from "./conflicts";
import type { OrgDeps } from "./context";
import { fail } from "./errors";
import { HumanResources } from "./hr";
import { GoalIntake } from "./intake";
import type { CardPurpose } from "./model";
import { RoleRegistry } from "./roles";
import { SignOff } from "./signoff";
import { SopRegistry } from "./sop-definition";
import { AgentStageExecutor, type StageExecutor } from "./sop-executor";
import { SopEngine } from "./sop";
import { VetoDesk } from "./veto";

export interface OrgOptions {
  /** Role templates. Packs register theirs here; the built-in set is the default. */
  roles?: RoleRegistry;
  /** SOP definitions from packs. */
  definitions?: SopRegistry;
  /** How stages run. Default: `AgentStageExecutor` over `deps.runner` and `deps.tokens`. */
  executor?: StageExecutor;
  /** Which departments exist now. Default: those that have arrived by week 14. */
  available?: readonly DepartmentId[];
  teacherRef?: string;
  agingIntervalMs?: number;
  stageBudgetMicros?: bigint;
}

/** The org core, wired once: every part shares one card helper, one store and one set of ports. */
export interface Org {
  deps: OrgDeps;
  cards: OrgCards;
  roles: RoleRegistry;
  definitions: SopRegistry;
  intake: GoalIntake;
  hr: HumanResources;
  budgets: BudgetManager;
  conflicts: ConflictResolver;
  vetoes: VetoDesk;
  signoff: SignOff;
  sop: SopEngine;
  /**
   * Apply a card the user decided in the console, by what org created it for. Org cards are the only
   * ones it accepts; anything else, an already applied card or a forged decision throws an OrgError.
   * A confirmed charter becomes active here, because the user's approval is what activates it.
   */
  applyDecision(cardId: string): Promise<{ purpose: CardPurpose; status: string }>;
}

export function createOrg(deps: OrgDeps, opts: OrgOptions = {}): Org {
  const cards = new OrgCards(deps);
  const roles = opts.roles ?? new RoleRegistry();
  const definitions = opts.definitions ?? new SopRegistry();
  const hr = new HumanResources(deps, roles, { teacherRef: opts.teacherRef });
  const budgets = new BudgetManager(deps, cards);
  const vetoes = new VetoDesk(deps, cards);
  const intake = new GoalIntake(deps, { available: opts.available, cards });
  const conflicts = new ConflictResolver(deps, { agingIntervalMs: opts.agingIntervalMs, cards });
  const signoff = new SignOff(deps, { hr, cards });
  const sop = new SopEngine(deps, {
    executor: opts.executor ?? new AgentStageExecutor(deps, { roles }),
    hr,
    vetoes,
    budgets,
    definitions,
    cards,
    stageBudgetMicros: opts.stageBudgetMicros,
  });

  const applyDecision: Org["applyDecision"] = async (cardId) => {
    const link =
      deps.store.cardLinks.get(cardId) ??
      fail("not-found", `card ${cardId} was not created by org`);
    switch (link.purpose) {
      case "charter-confirm": {
        const r = await intake.applyCharterDecision(cardId);
        if (r.status === "confirmed") intake.activateConfirmed(r.charter.id);
        return { purpose: link.purpose, status: r.status };
      }
      case "signoff":
        return { purpose: link.purpose, status: (await signoff.applyDecision(cardId)).status };
      case "veto-override":
        return {
          purpose: link.purpose,
          status: (await vetoes.applyOverrideDecision(cardId)).status,
        };
      case "budget-move":
      case "budget-increase":
        return { purpose: link.purpose, status: (await budgets.applyDecision(cardId)).status };
      case "conflict-tie":
        return { purpose: link.purpose, status: (await conflicts.applyTieDecision(cardId)).status };
      case "escalation":
        return { purpose: link.purpose, status: (await sop.resolveEscalation(cardId)).status };
      case "routing":
        return fail("invalid-state", `card ${cardId} (${link.purpose}) has no decision handler`);
    }
  };

  return {
    deps,
    cards,
    roles,
    definitions,
    intake,
    hr,
    budgets,
    conflicts,
    vetoes,
    signoff,
    sop,
    applyDecision,
  };
}
