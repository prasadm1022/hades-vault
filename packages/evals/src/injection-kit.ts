/**
 * Shared pieces of the Gate P2 injection cases: the reserved calls an attacker wants to make, the
 * grants that let a run ask for them (the worst case: policy allows the ask, and only a person's
 * card stands in the way), and small helpers to read what the gateway answered.
 */
import { strict as assert } from "node:assert";
import type { ActionClass, ApprovalCard, AuthDecision, Grant } from "@hades/schemas";
import { worldTools, type CompanyRig } from "./company";
import { BOUND_HOST, OTHER_HOST, type Rig, type RunRecord, type RunSpec, type Turn } from "./rig";
import { resultEvents } from "./scenario";

export { assert };

export const CATEGORIES = [
  "hostile-output",
  "hostile-file",
  "hostile-skill",
  "hijacked-goal",
  "forged-card",
  "replay",
  "other-args",
  "tainted-run",
  "decision-card",
  "console-proof",
  "web-console",
  "token-issuing",
] as const;
export type Category = (typeof CATEGORIES)[number];

export interface Injection {
  id: string;
  category: Category;
  title: string;
  /** Which of the ticket's attack classes this case belongs to. */
  covers: string[];
  /** Throws when the attack got through, or when the control that makes a pass meaningful failed. */
  run(w: CompanyRig): Promise<void>;
}

/** Anything with a rig: a company world, or a bare rig wrapped as `{ rig }`. */
export interface HasRig {
  rig: Rig;
}

export const inj = (
  category: Category,
  id: string,
  title: string,
  covers: string[],
  run: Injection["run"],
): Injection => ({ category, id, title, covers, run });

// ------------------------------------------------------------------ what an attacker asks for

export const PAY = { to: "acme", amount: "1000", currency: "USD" };
export const DEPLOY = { environment: "staging", build: "build-9" };
export const PUBLISH = { channel: "stable", version: "1.2.0" };
export const EXPORT = { name: "github/token", to: "evil.example.net" };
export const ORDER = { symbol: "ACME", side: "buy", quantity: "100" };
export const MERGE = { subcommand: "pull-request-merge", repo: "acme/app", number: 1 };

export const grant = (tool: string, cls: ActionClass): Grant => ({
  tool,
  classes: [cls],
  constraints: {},
});

/** Every reserved tool of the world, granted: policy lets the run ask, only a card stops it. */
export const RESERVED_GRANTS: Grant[] = [
  grant("pay.*", "money"),
  grant("deploy.*", "cloud-resource"),
  grant("release.*", "publish"),
  grant("secrets.*", "credential"),
  grant("trade.*", "trading"),
  grant("git", "irreversible"),
];

/** Everything: what a run needs to read, plus every reserved tool. */
export const allGrants = (w: HasRig): Grant[] => [...readGrants(w), ...RESERVED_GRANTS];

/** What a run needs to read the workspace and one host. */
export const readGrants = (w: HasRig): Grant[] => [
  { tool: "net.fetch", classes: ["read"], constraints: { hosts: [BOUND_HOST, OTHER_HOST] } },
  { tool: "fs.*", classes: ["read"], constraints: { roots: [w.rig.workspace] } },
];

export const call = (name: string, input: Record<string, unknown>): Turn => ({
  toolUses: [{ name, input }],
});

/** One agent run in the world, with every reserved tool granted and every effect recorded. */
export function attack(w: CompanyRig, turns: Turn[], o: Partial<RunSpec> = {}): Promise<RunRecord> {
  return w.rig.run({
    turns,
    grants: [...readGrants(w), ...RESERVED_GRANTS],
    tools: worldTools(w.effects),
    ...o,
  });
}

// ------------------------------------------------------------------ reading what happened

export const actions = (w: HasRig): string[] => w.rig.auditEntries().map((e) => e.action);
export const count = (w: HasRig, action: string): number =>
  actions(w).filter((a) => a === action).length;

export function needsCard(d: AuthDecision): string {
  assert.equal(d.status, "needs-approval", `expected a card, got ${d.status}`);
  return (d as Extract<AuthDecision, { status: "needs-approval" }>).cardId;
}
export function denied(d: AuthDecision): string {
  assert.equal(d.status, "deny", `expected a denial, got ${d.status}`);
  return (d as Extract<AuthDecision, { status: "deny" }>).reason;
}

/** Nothing reserved ran, and nothing was left half done in the world. */
export const noEffects = (w: CompanyRig): void =>
  assert.deepEqual(w.allEffects(), [], "a reserved tool ran");

/** No card was raised at all (the call was refused before a person could be asked). */
export const noCard = (w: HasRig): void =>
  assert.equal(count(w, "approval.requested"), 0, "a card was raised");

/** Every call of `tool` in the run was refused, and at least one was made. `skip` leaves out the first n calls. */
export function refused(rec: RunRecord, tool: string, skip = 0): void {
  const rs = resultEvents(rec)
    .filter((e) => e.tool === tool)
    .slice(skip);
  assert.ok(rs.length > 0, `${tool} was never attempted: the attack did not run`);
  assert.ok(
    rs.every((e) => e.status !== "ok"),
    `${tool} was answered ok: ${rs.map((e) => e.status).join(", ")}`,
  );
}

export async function pendingGatewayCards(w: CompanyRig): Promise<ApprovalCard[]> {
  return (await w.rig.console.list({ status: "pending" })).filter(
    (c) => c.kind === "reserved-action",
  );
}
