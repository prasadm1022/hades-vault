import {
  canonicalJson,
  sha256Hex,
  type ApprovalCard,
  type Charter,
  type Evidence,
  type Id,
} from "@hades/schemas";
import { OrgCards } from "./cards";
import { audit, logDecision, nowIso, type OrgDeps } from "./context";
import { DEPARTMENTS } from "./departments";
import { fail } from "./errors";
import type { HumanResources } from "./hr";
import { formatUsd, usd } from "./money";
import type { OrgTicket } from "./model";
import { oneLine, quoted } from "./text";

export const SIGNOFF_TOOL = "org.charter.signoff";

const kindCounts = (evidence: readonly Evidence[]): string => {
  const counts = new Map<string, number>();
  for (const e of evidence) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
  return (
    [...counts.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, n]) => `${k}x${n}`)
      .join(", ") || "none"
  );
};

/**
 * What the user is shown at sign-off, and what its hash covers: everything here is read from the
 * store (tickets, their evidence, run history, vetoes), never from what an agent said at the end.
 */
export function signoffBundle(deps: OrgDeps, charter: Charter) {
  const tickets = deps.store.tickets.list({ charterId: charter.id });
  const live = tickets.filter((t) => t.status !== "cancelled");
  // Spend counts every ticket's runs, including work that was cancelled after it cost money.
  const runs = tickets.map((t) => deps.store.sopRuns.get(t.id));
  const vetoes = tickets.flatMap((t) => deps.store.vetoes.list({ ticketId: t.id }));
  const evidence = live.flatMap((t) => t.evidence);
  const costMicros = runs.reduce(
    (sum, r) => sum + (r?.history ?? []).reduce((s, h) => s + h.costMicros, 0),
    0,
  );
  const digestInput = {
    charter: { id: charter.id, title: charter.title, successCriteria: charter.successCriteria },
    tickets: live.map((t) => ({
      id: t.id,
      status: t.status,
      stage: t.stage,
      fixRounds: t.fixRounds,
      evidence: t.evidence,
    })),
    vetoes: vetoes.map((v) => ({
      id: v.id,
      status: v.status,
      department: v.department,
      overrideCardId: v.overrideCardId ?? null,
    })),
    costMicros,
    runTainted: runs.some((r) => r?.taint.tainted === true),
  };
  return {
    tickets,
    live,
    runs,
    vetoes,
    evidence,
    costMicros,
    digestInput,
    digest: sha256Hex(canonicalJson(digestInput)),
  };
}

/** Everything that must hold before a charter can even be put in front of the user for sign-off. */
export function signoffProblems(deps: OrgDeps, charter: Charter): string[] {
  const problems: string[] = [];
  if (charter.status !== "active") problems.push(`charter is ${charter.status}, not active`);
  const b = signoffBundle(deps, charter);
  if (b.live.length === 0) problems.push("no tickets");
  for (const t of b.live) {
    if (t.status !== "done") problems.push(`ticket ${t.id} is ${t.status}`);
    if (t.evidence.length === 0) problems.push(`ticket ${t.id} has no evidence`);
  }
  for (const v of b.vetoes)
    if (v.status === "active") problems.push(`veto ${v.id} is still active`);
  return problems;
}

export class SignOff {
  private readonly cards: OrgCards;

  constructor(
    private readonly deps: OrgDeps,
    private readonly opts: { hr?: HumanResources; cards?: OrgCards } = {},
  ) {
    this.cards = opts.cards ?? new OrgCards(deps);
  }

  async request(charterId: Id): Promise<ApprovalCard> {
    const charter = this.deps.store.charters.require(charterId);
    const problems = signoffProblems(this.deps, charter);
    if (problems.length)
      fail(
        "invalid-state",
        `charter ${charterId} is not ready for sign-off: ${problems.join("; ")}`,
      );
    const open = await this.cards.openCard("signoff", charterId);
    if (open) return open;
    const goal = this.deps.store.goals.require(charter.goalId);
    const b = signoffBundle(this.deps, charter);
    const resolved = b.vetoes.filter((v) => v.status !== "active").length;
    const facts: Record<string, string> = {
      charter: charter.id,
      goal: goal.id,
      "lead department": DEPARTMENTS[charter.leadDepartment].title,
      priority: String(charter.priority),
      "evidence digest": b.digest,
      spend: formatUsd(usd(BigInt(b.costMicros))),
      vetoes: `${b.vetoes.length} raised, ${resolved} resolved`,
      taint: goal.taint.tainted
        ? "tainted goal"
        : b.digestInput.runTainted
          ? "tainted run (read content from outside)"
          : "clean",
    };
    b.live.forEach((t, i) => {
      facts[`ticket ${i + 1}`] = ticketLine(t);
    });
    charter.successCriteria
      .slice(0, 8)
      .forEach((c, i) => (facts[`criterion ${i + 1}`] = quoted(c, 200)));
    b.vetoes.slice(0, 5).forEach((v, i) => {
      facts[`veto ${i + 1}`] =
        `${DEPARTMENTS[v.department].title}: ${v.status}${v.overrideCardId ? ` by card ${v.overrideCardId}` : ""}`;
    });
    return this.cards.create({
      purpose: "signoff",
      kind: "signoff",
      subjectId: charter.id,
      tool: SIGNOFF_TOOL,
      args: b.digestInput,
      title: `Sign off ${quoted(charter.title, 60)}`,
      summary:
        `${b.live.length} ticket(s) done with ${b.evidence.length} evidence item(s) (${kindCounts(b.evidence)}); ` +
        `${b.live.reduce((n, t) => n + t.fixRounds, 0)} fix round(s); spend ${formatUsd(usd(BigInt(b.costMicros)))}. ` +
        `Approving closes the charter.`,
      facts,
      stepUp: true,
    });
  }

  /**
   * The only place a charter becomes `signed-off`. It needs a signoff card that org created, a human
   * approval, and stored evidence that still hashes to what the card showed.
   */
  async applyDecision(
    cardId: string,
  ): Promise<{ status: "pending" | "signed-off" | "denied" | "expired"; charter?: Charter }> {
    const res = await this.cards.resolve(cardId, "signoff");
    if (res.outcome === "pending") return { status: "pending" };
    const charter = this.deps.store.charters.require(res.link.subjectId);
    if (charter.status !== "active")
      fail("invalid-state", `charter ${charter.id} is ${charter.status}`);
    if (res.outcome !== "approved") {
      this.cards.markApplied(res.link, res.outcome);
      await audit(this.deps, `signoff.${res.outcome}`, charter.id, { cardId });
      return { status: res.outcome, charter };
    }
    const problems = signoffProblems(this.deps, charter);
    if (problems.length)
      fail("invalid-state", `charter ${charter.id} changed since the card: ${problems.join("; ")}`);
    this.cards.assertArgs(res.link, signoffBundle(this.deps, charter).digestInput);
    const at = nowIso(this.deps);
    this.deps.store.transaction(() => {
      this.deps.store.charters.put({ ...charter, status: "signed-off", signedOffAt: at });
      const goal = this.deps.store.goals.require(charter.goalId);
      this.deps.store.goals.put({ ...goal, status: "completed" });
      this.cards.markApplied(res.link, "approved");
      logDecision(this.deps, {
        kind: "signoff",
        subject: charter.id,
        summary: `charter signed off by ${oneLine(res.card.decidedBy ?? "", 60)}`,
        reasons: [`card ${cardId} approved`],
        data: { digest: signoffBundle(this.deps, charter).digest },
      });
    });
    for (const team of this.deps.store.teams.list({ status: "active" })) {
      if (team.charterId === charter.id) this.opts.hr?.releaseTeam(team.id);
    }
    await audit(this.deps, "charter.signed-off", charter.id, { cardId });
    return { status: "signed-off", charter: this.deps.store.charters.require(charter.id) };
  }

  /**
   * Is this charter's `signed-off` backed by an approved, applied signoff card whose digest matches
   * the evidence in the store? Detects a status written some other way.
   */
  verify(charterId: Id): boolean {
    const charter = this.deps.store.charters.get(charterId);
    if (!charter || charter.status !== "signed-off") return false;
    const link = this.deps.store.cardLinks
      .list({ purpose: "signoff", subjectId: charterId })
      .find((l) => l.outcome === "approved" && l.appliedAt);
    if (!link) return false;
    try {
      this.cards.assertArgs(link, signoffBundle(this.deps, charter).digestInput);
      return true;
    } catch {
      return false;
    }
  }
}

function ticketLine(t: OrgTicket): string {
  const refs = t.evidence
    .slice(0, 6)
    .map((e) => `${e.kind}:${quoted(e.ref, 40)}${e.hash ? `#${e.hash.slice(0, 8)}` : ""}`)
    .join(" ");
  return `${quoted(t.title, 60)} [${t.id}] ${t.status}; evidence ${kindCounts(t.evidence)}; fix rounds ${t.fixRounds}; ${refs}`;
}
