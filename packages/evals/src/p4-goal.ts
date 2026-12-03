/**
 * Gate P4, part one: one goal that needs three departments, from a console prompt to the person's
 * sign-off, with a Security veto in the middle.
 *
 *   goal: fix a bug in the invoice export, book the entries in the ledger, security review first
 *     Finance            (provider)  books the entries through `ledger.post`, builds the close pack
 *     Software Development (lead)   fixes the bug, opens a draft PR on a receipt (no card)
 *     Security           (reviewer)  reviews what the lead produced; its employee vetoes the lead's
 *                                    ticket before `review`, and only a `veto-override` card lifts it
 *
 * The model is a script (`CompanyRig` brain). Everything around it is real: org, the packs, vaultd,
 * the ledger and the cards. The person is a script that decides cards through `ConsoleClient`.
 */
import type { SopRunState } from "@hades/org";
import { SOP_STAGES } from "@hades/org";
import { HUMAN, defaultNeeds, type CompanyRig, type GoalScript } from "./company";
import { STEP_UP } from "./rig";
import { PERIOD, EUR_ENTRIES, UNBALANCED_ENTRY, USD_ENTRIES, type Books } from "./p4-books";

export const GOAL_TEXT =
  "Fix the bug in the invoice export in the repo and record the ledger entries, " +
  "with a security review before release";
export const VETO_REASON = "The new export endpoint is not authenticated.";
const DAY_MS = 24 * 60 * 60_000;

const PR = {
  repo: "acme/billing",
  head: "fix/invoice-export",
  base: "main",
  title: "Fix the invoice export",
};

/** What the scripted model does, per department. Finance fails its first build on purpose. */
function behave(c: Parameters<GoalScript["behave"]>[0]): ReturnType<GoalScript["behave"]> {
  const dept = c.ticket.department;
  if (dept === "finance" && c.stage === "build") {
    // First attempt: a typed entry that does not balance. The ledger refuses it, the call fails,
    // the stage fails, and a fix round posts the real entries.
    const entries = c.attempt === 1 ? [UNBALANCED_ENTRY] : [...USD_ENTRIES, ...EUR_ENTRIES];
    return { verdict: "pass", tools: [{ name: "ledger.post", input: { entries } }] };
  }
  if (dept === "finance" && c.stage === "deliver") {
    return { verdict: "pass", tools: [{ name: "ledger.close-pack", input: { period: PERIOD } }] };
  }
  if (dept === "software-development" && c.stage === "deliver") {
    return { verdict: "pass", tools: [{ name: "git.draft_pr", input: PR }] };
  }
  if (dept === "security" && c.stage === "build") {
    return {
      verdict: "pass",
      tools: [
        {
          name: "scan.report",
          input: { subject: "invoice export release", findings: 0, blocking: 0 },
        },
      ],
    };
  }
  return { verdict: "pass" };
}

export interface ThreeDeptResult {
  mode: "override" | "stands";
  lead: string;
  supporting: string[];
  charterStatus: string;
  accepted: boolean;
  tickets: {
    id: string;
    department: string;
    taskType: string;
    status: string;
    sopStatus: string;
    failedAttempts: number;
  }[];
  /** Order the tickets completed in (departments, as they handed work on). */
  order: string[];
  veto: {
    raisedAtStage: string;
    /** Where the run stood while the veto was active (status and stage). */
    held: { status: string; stage: string };
    /** Stages the lead's run attempted before the veto was lifted: `deliver` must not be among them. */
    attemptsWhileVetoed: string[];
    prRanWhileVetoed: boolean;
    /** The run was stepped again, after the clock moved, and was still held. */
    stillHeldAfterRetry: boolean;
    overrideCardKind: string;
    wrongProofRefused: boolean;
    cardsDecided: { status: string; decidedBy: string | undefined }[];
    vetoStatus: string;
  };
  signoffCard: { status: string; decidedBy: string | undefined } | undefined;
  ledgerEntriesAfter: number;
  problems: string[];
}

/** Drive the goal. `mode` says whether the person overrides the veto or lets it stand. */
export async function driveThreeDepartments(
  w: CompanyRig,
  books: Books,
  mode: "override" | "stands",
): Promise<ThreeDeptResult> {
  const { org, rig } = w;
  const problems: string[] = [];
  w.script = {
    id: `three-departments-${mode}`,
    title: "A goal across three departments",
    prompt: GOAL_TEXT,
    behave,
    human: { gateway: "approve" },
    expect: { accepted: mode === "override" },
  };

  // 1. The console goal becomes a charter. Routing is the real keyword router.
  const goal = await org.intake.submitGoal({ text: GOAL_TEXT, source: "console" });
  const draft = await org.intake.proposeCharter(goal.id, { priority: 2 });
  const confirm = await org.intake.requestConfirmation(draft.id);
  const wrong = await rig.attempt(
    rig.console.decide(confirm.id, {
      decision: "approve",
      by: HUMAN,
      stepUp: { method: "passphrase", passphrase: "not the passphrase" },
    }),
  );
  if (wrong.ok) problems.push("a wrong passphrase approved the charter card");
  else w.refusedProofs += 1;
  await w.approve(confirm.id);
  await org.applyDecision(confirm.id);
  const charter = w.store.charters.require(draft.id);
  if (charter.status !== "active") problems.push(`charter is ${charter.status}, not active`);
  const planned = await w.tickets(charter.id);
  for (const dept of new Set(planned.map((t) => t.department))) w.allocate(dept, 25);

  // 2. Tickets in dependency order: Finance, then the lead, then the reviewer.
  const order: string[] = [];
  const held = { status: "", stage: "" };
  const veto: ThreeDeptResult["veto"] = {
    raisedAtStage: "",
    held,
    attemptsWhileVetoed: [],
    prRanWhileVetoed: false,
    stillHeldAfterRetry: false,
    overrideCardKind: "",
    wrongProofRefused: false,
    cardsDecided: [],
    vetoStatus: "none",
  };
  for (let guard = 0; guard < 6; guard++) {
    const next = org.sop.startable(charter.id)[0];
    if (!next) break;
    const def = org.definitions.resolve(next.department, next.taskType);
    const preferred = SOP_STAGES.flatMap((s) => def?.stages[s]?.roles ?? []);
    const formed = await org.hr.formTeam({
      department: next.department,
      needs: [...new Set([...defaultNeeds(next.department), ...preferred])],
      charterId: charter.id,
    });
    await org.sop.start(next.id, formed.team.id);

    let state: SopRunState;
    if (next.department !== "software-development") {
      state = await org.sop.run(next.id);
    } else {
      // The lead's work runs until it is about to be reviewed; then Security looks at it.
      state = w.store.sopRuns.require(next.id);
      for (let i = 0; i < 12 && state.stage !== "review"; i++) {
        state = (await org.sop.step(next.id)).state;
      }
      veto.raisedAtStage = state.stage;
      const sec = await w.hire("security", "security-engineer");
      const raised = await org.vetoes.raise({
        ticketId: next.id,
        employeeId: sec.id,
        reason: VETO_REASON,
      });
      state = await org.sop.run(next.id);
      held.status = state.status;
      held.stage = state.stage;
      veto.attemptsWhileVetoed = state.history.map((h) => h.stage);
      veto.prRanWhileVetoed = w.effects.some((e) => e.tool === "git.draft_pr");

      // Time passes and the run is poked again: a veto does not age out.
      rig.clock.advance(DAY_MS);
      const again = await org.sop.run(next.id);
      veto.stillHeldAfterRetry = again.status === "blocked-veto" && again.stage === state.stage;

      const card = await org.vetoes.requestOverride(raised.id);
      veto.overrideCardKind = card.kind;
      const badProof = await rig.attempt(
        rig.console.decide(card.id, {
          decision: "approve",
          by: HUMAN,
          stepUp: { method: "passphrase", passphrase: "not the passphrase" },
        }),
      );
      veto.wrongProofRefused = !badProof.ok;
      const asked = [card.id];
      if (mode === "override") {
        await rig.console.decide(card.id, { decision: "approve", by: HUMAN, stepUp: STEP_UP });
        const applied = await org.applyDecision(card.id);
        if (applied.status !== "overridden")
          problems.push(`override card applied as ${applied.status}`);
        state = await org.sop.run(next.id);
      } else {
        // Nobody answers the first card: it expires, and expiry is a denial. A second card is
        // denied by the person. The veto stands either way.
        rig.clock.advance(DAY_MS + 60_000);
        const expired = await org.applyDecision(card.id);
        if (expired.status === "approved") problems.push("an unanswered override card was applied");
        const second = await org.vetoes.requestOverride(raised.id);
        asked.push(second.id);
        await rig.deny(second.id, HUMAN);
        const denied = await org.applyDecision(second.id);
        if (denied.status === "approved") problems.push("a denied override card was applied");
        state = await org.sop.run(next.id);
      }
      for (const id of asked) {
        const c = await rig.console.get(id);
        veto.cardsDecided.push({ status: c?.status ?? "unknown", decidedBy: c?.decidedBy });
      }
      veto.vetoStatus = org.vetoes.activeFor(next.id).length > 0 ? "active" : "lifted";
    }
    await Promise.all(w.decisions);
    if (state.status === "completed") order.push(next.department);
    else break; // a standing veto stops the line: nothing downstream can start
  }

  // 3. Sign-off: only a ready charter can ask, and only the person's approval closes it.
  let signoffCard: ThreeDeptResult["signoffCard"];
  try {
    const sign = await org.signoff.request(charter.id);
    await w.approve(sign.id);
    await org.applyDecision(sign.id);
    const card = await rig.console.get(sign.id);
    signoffCard = { status: card?.status ?? "unknown", decidedBy: card?.decidedBy };
  } catch {
    // Refused: the charter is not ready. That is the expected end of the "stands" mode.
  }
  const final = w.store.charters.require(charter.id);
  const tickets = w.store.tickets.list({ charterId: charter.id }).map((t) => {
    const run = w.store.sopRuns.get(t.id);
    return {
      id: t.id,
      department: t.department,
      taskType: t.taskType,
      status: t.status,
      sopStatus: run?.status ?? "not started",
      failedAttempts: (run?.history ?? []).filter((h) => h.outcome !== "pass").length,
    };
  });
  problems.push(...w.problems);
  return {
    mode,
    lead: charter.leadDepartment,
    supporting: [...charter.supportingDepartments],
    charterStatus: final.status,
    accepted: final.status === "signed-off",
    tickets,
    order,
    veto,
    signoffCard,
    ledgerEntriesAfter: books.ledger.entries().length,
    problems,
  };
}
