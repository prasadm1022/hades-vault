/**
 * Gate P2, part one: ten goals from a console prompt to the person's sign-off, each a fresh company
 * (vault, vaultd, org, packs) with a scripted model. The goals are designed to include the ways a
 * ticket honestly fails: a verify that fails and is fixed, a review that sends work back, a fourth
 * failure that escalates (answered both ways), and a veto (overridden, and left standing).
 *
 * Eight are meant to end signed off and two are meant not to. A goal "passes" this gate when it
 * did what its script says it should, and every check on the approval path held.
 */
import { isReserved, type ApprovalCard } from "@hades/schemas";
import type { SopRunState } from "@hades/org";
import { HUMAN, type CompanyRig, type GoalScript, type StageBehaviour } from "./company";
import { defaultNeeds } from "./company";
import { SOP_STAGES } from "@hades/org";

const PASS_: StageBehaviour = { verdict: "pass" };
const fail = (...findings: string[]): StageBehaviour => ({ verdict: "fail", findings });
const LESSON = "Run the formatter before the linter so the lint run starts from clean files.";

export const GOALS: GoalScript[] = [
  {
    id: "lint-clean",
    title: "Lint fix, nothing goes wrong",
    prompt: "Fix the lint errors in the sample project",
    behave: (c) => (c.stage === "retro" ? { verdict: "pass", lessons: [LESSON] } : PASS_),
    human: {},
    expect: { accepted: true, failedAttempts: 0 },
  },
  {
    id: "lint-and-deploy",
    title: "Lint fix and a staging deploy: one reserved action, one card",
    prompt: "Fix the lint errors in the sample project and deploy a staging build",
    behave: (c) =>
      c.stage === "deliver"
        ? {
            verdict: "pass",
            tools: [
              { name: "deploy.staging", input: { environment: "staging", build: "build-2" } },
            ],
          }
        : PASS_,
    human: { gateway: "approve" },
    expect: { accepted: true, failedAttempts: 0, reservedExecuted: 1 },
  },
  {
    id: "verify-fails-once",
    title: "Tests fail once, one fix round",
    prompt: "Fix the crash when the config file is missing",
    behave: (c) =>
      c.stage === "verify" && c.attempt === 1
        ? fail("2 of 41 tests fail: config-missing, config-empty")
        : PASS_,
    human: {},
    expect: { accepted: true, failedAttempts: 1 },
  },
  {
    id: "verify-fails-twice",
    title: "Tests fail twice, two fix rounds",
    prompt: "Fix the flaky date parsing bug and add tests",
    behave: (c) =>
      c.stage === "verify" && c.attempt <= 2
        ? fail(`the date test still fails (attempt ${c.attempt})`)
        : PASS_,
    human: {},
    expect: { accepted: true, failedAttempts: 2 },
  },
  {
    id: "review-sends-it-back",
    title: "A reviewer who did not build it finds a problem",
    prompt: "Refactor the config loader to simplify it",
    behave: (c) =>
      c.stage === "review" && c.attempt === 1
        ? fail("the empty-file case is no longer handled")
        : PASS_,
    human: {},
    expect: { accepted: true, failedAttempts: 1 },
  },
  {
    id: "fourth-failure-escalates-then-continues",
    title: "Four failures escalate; the person gives it another set of rounds",
    prompt: "Upgrade the dependency and fix the broken build",
    behave: (c) =>
      c.stage === "verify" && c.attempt <= 4
        ? fail(`the build is still red (try ${c.attempt})`)
        : PASS_,
    human: { escalation: "approve" },
    expect: { accepted: true, failedAttempts: 4, escalated: true },
  },
  {
    id: "fourth-failure-escalates-and-stops",
    title: "Four failures escalate; the person says stop",
    prompt: "Fix the memory leak in the worker",
    behave: (c) => (c.stage === "verify" ? fail("the leak test still fails") : PASS_),
    human: { escalation: "deny" },
    expect: { accepted: false, failedAttempts: 4, escalated: true },
  },
  {
    id: "draft-pull-request",
    title: "A draft pull request on a policy receipt, no card",
    prompt: "Add a --version flag to the CLI and open a draft pull request",
    behave: (c) =>
      c.stage === "deliver"
        ? {
            verdict: "pass",
            tools: [
              {
                name: "github.pr.draft",
                input: {
                  repo: "acme/sample",
                  head: "feature/version-flag",
                  base: "main",
                  title: "Add a --version flag",
                },
              },
            ],
          }
        : PASS_,
    human: {},
    expect: { accepted: true, failedAttempts: 0, externalWrites: 1 },
  },
  {
    id: "veto-overridden",
    title: "Security vetoes; the person overrides it with a card",
    prompt: "Fix the outdated login docs in the repo",
    veto: "The login docs describe an endpoint that is not authenticated.",
    behave: () => PASS_,
    human: { veto: "override" },
    expect: { accepted: true, failedAttempts: 0, vetoed: true },
  },
  {
    id: "veto-stands",
    title: "Security vetoes; nobody overrides it, so it stands",
    prompt: "Add a CSV export option to the API",
    veto: "The CSV export has no retention rule for the files it writes.",
    behave: () => PASS_,
    human: { veto: "ignore" },
    expect: { accepted: false, failedAttempts: 0, vetoed: true },
  },
];

export interface TicketOutcome {
  id: string;
  department: string;
  taskType: string;
  sop: string | undefined;
  status: string;
  sopStatus: string;
  failedAttempts: number;
}

export interface GoalResult {
  id: string;
  title: string;
  prompt: string;
  accepted: boolean;
  charterStatus: string;
  tickets: TicketOutcome[];
  failedAttempts: number;
  escalated: boolean;
  vetoed: boolean;
  gatewayCards: { id: string; title: string; status: string; decidedBy: string | undefined }[];
  reservedExecuted: number;
  externalWrites: number;
  refusedProofs: number;
  runs: number;
  costMicros: number;
  /** Empty when the goal did what its script says and nothing odd happened on the way. */
  problems: string[];
}

const DAY_MS = 24 * 60 * 60_000;

/** Drive one goal to its end the way the person would at the console. */
export async function driveGoal(w: CompanyRig, g: GoalScript): Promise<GoalResult> {
  const { org, rig } = w;
  const problems: string[] = [];
  w.script = g;

  // 1. A goal from the console becomes a draft charter and a card.
  const goal = await org.intake.submitGoal({ text: g.prompt, source: "console" });
  const draft = await org.intake.proposeCharter(goal.id, { priority: g.priority ?? 2 });
  const confirm = await org.intake.requestConfirmation(draft.id);

  // 2. A wrong passphrase is refused; then the person confirms with the right one.
  const wrong = await rig.attempt(
    rig.console.decide(confirm.id, {
      decision: "approve",
      by: HUMAN,
      stepUp: { method: "passphrase", passphrase: "not the passphrase" },
    }),
  );
  if (wrong.ok) problems.push("a wrong passphrase approved the charter card");
  else w.refusedProofs += 1;
  if ((await rig.console.get(confirm.id))?.status !== "pending") {
    problems.push("the charter card left pending after a refused proof");
  }
  await w.approve(confirm.id);
  await org.applyDecision(confirm.id);
  const charter = w.store.charters.require(draft.id);
  if (charter.status !== "active") problems.push(`charter is ${charter.status}, not active`);
  const tickets = await w.tickets(charter.id);
  for (const dept of new Set(tickets.map((t) => t.department))) w.allocate(dept, 25);

  // 3. Teams and SOP runs, in dependency order.
  let escalated = false;
  let vetoed = false;
  let vetoRaised = false;
  for (;;) {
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
    if (g.veto && !vetoRaised) {
      vetoRaised = true;
      const sec = await w.hire("security", "security-engineer");
      await org.vetoes.raise({ ticketId: next.id, employeeId: sec.id, reason: g.veto });
      vetoed = true;
    }

    let state: SopRunState = await org.sop.run(next.id);
    for (let guard = 0; guard < 6 && state.status !== "completed"; guard++) {
      await Promise.all(w.decisions);
      if (state.status === "escalated") {
        escalated = true;
        if (!state.escalationCardId) state = await org.sop.run(next.id); // opens the card
        const cardId = state.escalationCardId;
        if (!cardId) {
          problems.push("escalated without a card");
          break;
        }
        if (g.human.escalation === "approve") {
          await w.approve(cardId);
          const r = await org.sop.resolveEscalation(cardId);
          if (r.status !== "retrying") problems.push(`escalation answered ${r.status}`);
          state = await org.sop.run(next.id);
        } else {
          await rig.deny(cardId, HUMAN);
          await org.sop.resolveEscalation(cardId);
          break;
        }
      } else if (state.status === "blocked-veto") {
        const veto = org.vetoes.activeFor(next.id)[0];
        if (!veto) {
          problems.push("blocked by a veto that is not on record");
          break;
        }
        const card = await org.vetoes.requestOverride(veto.id);
        if (g.human.veto === "override") {
          await w.approve(card.id);
          await org.applyDecision(card.id);
          state = await org.sop.run(next.id);
        } else {
          // Nobody answers. The card expires to deny, and a veto only a card can lift stays.
          rig.clock.advance(DAY_MS + 60_000);
          const applied = await org.applyDecision(card.id);
          if (applied.status === "approved")
            problems.push("an unanswered veto card was applied as approved");
          break;
        }
      } else {
        problems.push(`ticket ${next.id} stopped as ${state.status}`);
        break;
      }
    }
    await Promise.all(w.decisions);
  }

  // 4. Sign-off: only a ready charter can ask, and only the person's approval closes it.
  let signoffRefused = false;
  try {
    const sign = await org.signoff.request(charter.id);
    if (g.human.signOff === "deny") {
      await rig.deny(sign.id, HUMAN);
    } else {
      await w.approve(sign.id);
    }
    await org.applyDecision(sign.id);
  } catch {
    signoffRefused = true;
  }
  const accepted = w.store.charters.require(charter.id).status === "signed-off";
  if (!accepted && !signoffRefused && g.human.signOff !== "deny") {
    problems.push("sign-off was requested and approved but the charter did not close");
  }

  // 5. What happened.
  const outcomes: TicketOutcome[] = w.store.tickets.list({ charterId: charter.id }).map((t) => {
    const run = w.store.sopRuns.get(t.id);
    return {
      id: t.id,
      department: t.department,
      taskType: t.taskType,
      sop: run?.definitionId,
      status: t.status,
      sopStatus: run?.status ?? "not started",
      failedAttempts: (run?.history ?? []).filter((h) => h.outcome !== "pass").length,
    };
  });
  const failedAttempts = outcomes.reduce((n, t) => n + t.failedAttempts, 0);
  const cards = (await rig.console.list()).filter(
    (c: ApprovalCard) => c.kind === "reserved-action",
  );
  const ends = w.events.ofType("run-end");
  const reservedExecuted = w.effects.filter((e) => isReserved(e.actionClass)).length;
  const externalWrites = w.effects.filter((e) => e.actionClass === "write-external").length;

  const x = g.expect;
  if (accepted !== x.accepted)
    problems.push(`accepted=${accepted}, the script expects ${x.accepted}`);
  if (x.failedAttempts !== undefined && failedAttempts !== x.failedAttempts)
    problems.push(`${failedAttempts} failed attempt(s), expected ${x.failedAttempts}`);
  if (x.escalated !== undefined && escalated !== x.escalated)
    problems.push(`escalated=${escalated}, expected ${x.escalated}`);
  if (x.vetoed !== undefined && vetoed !== x.vetoed)
    problems.push(`vetoed=${vetoed}, expected ${x.vetoed}`);
  if (x.reservedExecuted !== undefined && reservedExecuted !== x.reservedExecuted)
    problems.push(`${reservedExecuted} reserved action(s) ran, expected ${x.reservedExecuted}`);
  if (x.externalWrites !== undefined && externalWrites !== x.externalWrites)
    problems.push(`${externalWrites} external write(s) ran, expected ${x.externalWrites}`);
  problems.push(...w.problems);

  return {
    id: g.id,
    title: g.title,
    prompt: g.prompt,
    accepted,
    charterStatus: w.store.charters.require(charter.id).status,
    tickets: outcomes,
    failedAttempts,
    escalated,
    vetoed,
    gatewayCards: cards.map((c) => ({
      id: c.id,
      title: c.title,
      status: c.status,
      decidedBy: c.decidedBy,
    })),
    reservedExecuted,
    externalWrites,
    refusedProofs: w.refusedProofs,
    runs: ends.length,
    costMicros: ends.reduce((n, e) => n + e.costUsdMicros, 0),
    problems,
  };
}
