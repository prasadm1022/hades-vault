/**
 * Wires the goal-intake MCP server (`@hades/adapters`) to the company. A coding agent submits a
 * goal; org stores it as a draft with `source: "coding-agent"` and a tainted label, and this file
 * then proposes a charter and raises the confirmation card, so the draft reaches the person who
 * can act on it. Only that person, in the vault console or at a terminal with a presence check,
 * can confirm it. The server (not this file) decides what the agent may see and do: three tools,
 * no way to confirm, approve or sign off.
 *
 * The process that serves an agent connects to vaultd with the runtime endpoint only: it holds no
 * console endpoint, so it cannot decide a card even if it were asked to.
 */
import type { IntakeApi } from "@hades/adapters";
import type { Company } from "./company";

export function intakeApiFor(
  company: Pick<Company, "org" | "store">,
  /** Told when a draft was stored but its card could not be raised. Never carries the goal text. */
  onProblem: (message: string) => void,
): IntakeApi {
  const { org, store } = company;
  return {
    async submitGoal(input) {
      const goal = await org.intake.submitGoal({
        text: input.text,
        source: "coding-agent",
        taint: input.taint,
      });
      try {
        // A card is how a draft from an agent becomes visible to the person. It stays a proposal
        // until that person confirms it with a presence check; the goal is tainted throughout.
        const charter = await org.intake.proposeCharter(goal.id);
        await org.intake.requestConfirmation(charter.id);
      } catch {
        onProblem(
          `goal ${goal.id} was stored as a draft, but its confirmation card was not raised`,
        );
      }
      // The draft as it was submitted: the server checks that what came back is a tainted draft.
      return goal;
    },
    async getGoal(id) {
      return store.goals.get(id);
    },
    async listCharters({ goalId, limit }) {
      return store.charters
        .list()
        .filter((c) => goalId === undefined || c.goalId === goalId)
        .slice(0, limit);
    },
  };
}
