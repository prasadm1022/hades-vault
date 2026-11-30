import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RESERVED_CLASSES, sha256Hex, type RunInput } from "@hades/schemas";
import { afterEach, describe, expect, it } from "vitest";
import { OrgError } from "../src/errors";
import { SOP_STAGES } from "../src/sop-stages";
import { SqliteOrgStore } from "../src/store/sqlite";
import {
  deferred,
  deptOf,
  failText,
  makeWorld,
  passText,
  perStage,
  startedTicket,
  stageOf,
  stepUntil,
  type World,
} from "./world";

const SW = "software-development" as const;

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmpDb = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "org-sop-"));
  dirs.push(dir);
  return join(dir, "org.db");
};
const never = (): Promise<never> => new Promise<never>(() => {});

describe("SOP engine: crashes and concurrent writers", () => {
  it("a crash mid-stage resumes at the same stage on another process, without redoing finished stages", async () => {
    const file = tmpDb();
    const store1 = new SqliteOrgStore(file);
    const reached = deferred();
    const w1 = makeWorld({
      store: store1,
      script: async (input) => {
        if (stageOf(input) === "build") {
          reached.resolve();
          return never(); // this "process" dies inside the build
        }
        return { finalText: passText(stageOf(input), deptOf(input)) };
      },
    });
    const { ticket } = await startedTicket(w1);
    void w1.org.sop.run(ticket.id);
    await reached.promise;

    // What the next process finds on disk: running, at build, with brief and plan done.
    const store2 = new SqliteOrgStore(file);
    const mid = store2.sopRuns.require(ticket.id);
    expect(mid).toMatchObject({ status: "running", stage: "build", fixRounds: 0 });
    expect(mid.history.map((h) => h.stage)).toEqual(["brief", "plan"]);

    const w2 = makeWorld({ store: store2, share: w1 });
    const state = await w2.org.sop.run(ticket.id);
    expect(state.status).toBe("completed");
    expect(w2.runner.calls.map(stageOf)).toEqual(["build", "verify", "review", "deliver", "retro"]);
    expect(state.history.map((h) => h.stage)).toEqual([...SOP_STAGES]);
    expect(w2.audit.entries.some((e) => e.action === "sop.resumed")).toBe(true);
    expect(store2.tickets.require(ticket.id).status).toBe("done");
    store1.close();
    store2.close();
  });

  it("keeps the fix rounds and findings it had when it died", async () => {
    const file = tmpDb();
    const store1 = new SqliteOrgStore(file);
    const reached = deferred();
    const w1 = makeWorld({
      store: store1,
      script: perStage({
        verify: (n) =>
          n === 1 ? { finalText: failText(["the parser drops the last row"]) } : undefined,
        build: (n) => {
          if (n < 2) return undefined;
          reached.resolve();
          return never();
        },
      }),
    });
    const { ticket } = await startedTicket(w1);
    void w1.org.sop.run(ticket.id);
    await reached.promise;

    const store2 = new SqliteOrgStore(file);
    expect(store2.sopRuns.require(ticket.id)).toMatchObject({
      status: "running",
      stage: "build",
      fixRounds: 1,
      findings: ["the parser drops the last row"],
    });
    const w2 = makeWorld({ store: store2, share: w1 });
    const state = await w2.org.sop.run(ticket.id);
    expect(state).toMatchObject({ status: "completed", fixRounds: 1 });
    expect(w2.runner.calls[0]?.task).toContain("the parser drops the last row");
    expect(w2.runner.calls.map(stageOf)[0]).toBe("build");
    store1.close();
    store2.close();
  });

  it("a stale step cannot overwrite what another process already committed", async () => {
    const gate = deferred();
    const reached = deferred();
    const w1 = makeWorld({
      script: async (input) => {
        if (stageOf(input) === "build") {
          reached.resolve();
          await gate.promise;
        }
        return { finalText: passText(stageOf(input), deptOf(input)) };
      },
    });
    const { ticket } = await startedTicket(w1);
    const p1 = w1.org.sop.run(ticket.id).then(
      () => "finished",
      (e: unknown) => e,
    );
    await reached.promise;
    // A second process takes the run over from `running` and finishes it.
    const w2 = makeWorld({ store: w1.store, share: w1 });
    expect((await w2.org.sop.run(ticket.id)).status).toBe("completed");

    gate.resolve();
    const r1 = await p1;
    expect(r1).toBeInstanceOf(OrgError);
    expect((r1 as OrgError).code).toBe("invalid-state");
    const final = w1.store.sopRuns.require(ticket.id);
    expect(final.status).toBe("completed");
    // The stale result was not recorded, but what it cost was.
    expect(final.history.filter((h) => h.stage === "build")).toHaveLength(1);
    expect(w1.org.budgets.require(SW).spent.amountMinor).toBe("8000");
  });

  it("one engine refuses to step the same ticket twice at once", async () => {
    const gate = deferred();
    const reached = deferred();
    const w = makeWorld({
      script: async (input) => {
        reached.resolve();
        await gate.promise;
        return { finalText: passText(stageOf(input), deptOf(input)) };
      },
    });
    const { ticket } = await startedTicket(w);
    const first = w.org.sop.step(ticket.id);
    await reached.promise;
    await expect(w.org.sop.step(ticket.id)).rejects.toMatchObject({ code: "invalid-state" });
    gate.resolve();
    expect((await first).state.stage).toBe("plan");
    // The refusal does not leave the ticket locked.
    expect((await w.org.sop.step(ticket.id)).state.stage).toBe("build");
  });
});

describe("SOP engine: runs that stop for an approval card", () => {
  /** The gateway makes a card and the run stops on it, as `AgentRunnerPort` reports it. */
  function approvalWorld() {
    const ref: { w?: World; cardId?: string } = {};
    const w = makeWorld({
      script: async (input: RunInput) => {
        const stage = stageOf(input);
        if (stage === "deliver" && !ref.cardId) {
          const card = await ref.w!.approvals.request({
            kind: "reserved-action",
            actionClass: "publish",
            title: "Publish the release notes",
            summary: "Post to the blog",
            facts: { tool: "publish.post" },
            tool: "publish.post",
            argsHash: "a".repeat(64),
            requestedBy: input.employeeId,
            ticketId: input.ticketId,
            requires: { stepUp: true, secondApprover: false },
            expiresAt: new Date(ref.w!.clock.now().getTime() + 3600_000).toISOString(),
          });
          ref.cardId = card.id;
          return { outcome: "needs-approval", pendingCardId: card.id, finalText: "" };
        }
        return { finalText: passText(stage, deptOf(input)) };
      },
    });
    ref.w = w;
    return { w, ref };
  }

  it("waits for a human, never decides the card, and carries on with the card cited once approved", async () => {
    const { w, ref } = approvalWorld();
    const { ticket } = await startedTicket(w);
    const waiting = await w.org.sop.run(ticket.id);
    expect(waiting).toMatchObject({
      status: "awaiting-approval",
      stage: "deliver",
      pendingCardId: ref.cardId,
    });
    const calls = w.runner.calls.length;
    await w.org.sop.run(ticket.id);
    await w.org.sop.run(ticket.id);
    expect(w.runner.calls).toHaveLength(calls);
    expect(w.approvals.cards.get(ref.cardId!)?.status).toBe("pending");

    w.approvals.decide(ref.cardId!, "approved", "user");
    const done = await w.org.sop.run(ticket.id);
    expect(done.status).toBe("completed");
    expect(done.approvedCardIds).toEqual([ref.cardId]);
    expect(w.runner.calls.at(-2)?.task).toContain(ref.cardId);
    const approval = w.store.tickets.require(ticket.id).evidence.find((e) => e.kind === "approval");
    expect(approval).toMatchObject({ ref: ref.cardId });
    expect(approval?.summary).toContain("approved by user");
    expect(w.audit.entries.some((e) => e.actor === "org" && e.action.includes("decide"))).toBe(
      false,
    );
  });

  it.each([
    ["the agent that asked", (w: World, id: string) => w.approvals.cards.get(id)!.requestedBy],
    ["the org itself", () => "org"],
    ["nobody", () => ""],
  ])("does not take an approval from %s", async (_who, by) => {
    const { w, ref } = approvalWorld();
    const { ticket } = await startedTicket(w);
    await w.org.sop.run(ticket.id);
    w.approvals.forceStatus(ref.cardId!, { status: "approved", decidedBy: by(w, ref.cardId!) });
    const calls = w.runner.calls.length;
    const state = await w.org.sop.run(ticket.id);
    expect(state.status).toBe("awaiting-approval");
    expect(state.approvedCardIds).toEqual([]);
    expect(w.runner.calls).toHaveLength(calls);
    expect(w.audit.entries.some((e) => e.action === "sop.approval-ignored")).toBe(true);
  });

  it("does not take an approval of a card that belongs to another ticket", async () => {
    const { w, ref } = approvalWorld();
    const { ticket } = await startedTicket(w);
    await w.org.sop.run(ticket.id);
    w.approvals.forceStatus(ref.cardId!, {
      status: "approved",
      decidedBy: "user",
      ticketId: "tk_somebody_else",
    });
    expect((await w.org.sop.run(ticket.id)).status).toBe("awaiting-approval");
  });

  it.each(["denied", "expired"] as const)(
    "a card that was %s fails the attempt: the agent is told not to retry the action",
    async (outcome) => {
      const { w, ref } = approvalWorld();
      const { ticket } = await startedTicket(w);
      await w.org.sop.run(ticket.id);
      if (outcome === "denied") w.approvals.decide(ref.cardId!, "denied", "user");
      else w.clock.advance(2 * 3600_000);
      const state = await w.org.sop.run(ticket.id);
      expect(state.status).toBe("completed");
      expect(state.fixRounds).toBe(1);
      const entry = state.history.find((h) => h.summary.includes(`was ${outcome}`));
      expect(entry).toMatchObject({ stage: "deliver", outcome: "fail" });
      expect(w.runner.calls.at(-2)?.task).toContain("do not retry that action");
      // Never counted as an approval.
      expect(state.approvedCardIds).toEqual([]);
    },
  );
});

describe("SOP engine: budget", () => {
  it("never starts a run it cannot pay for, and carries on when budget arrives by card", async () => {
    const w = makeWorld();
    const { ticket } = await startedTicket(w, { dollars: null });
    expect((await w.org.sop.run(ticket.id)).status).toBe("awaiting-budget");
    expect(w.runner.calls).toHaveLength(0);
    expect(w.tokens.issued).toHaveLength(0);

    // USD 1 is less than the USD 2 one stage may spend.
    w.org.budgets.allocate(SW, 1_000_000n);
    expect((await w.org.sop.run(ticket.id)).status).toBe("awaiting-budget");
    expect(w.runner.calls).toHaveLength(0);

    const card = await w.org.budgets.requestIncrease({ scope: SW, amountMicros: 9_000_000n });
    expect(card.status).toBe("pending");
    expect((await w.org.sop.run(ticket.id)).status).toBe("awaiting-budget");
    w.approvals.decide(card.id, "approved", "user");
    await w.org.applyDecision(card.id);
    expect((await w.org.sop.run(ticket.id)).status).toBe("completed");
    // The cap handed to every run is what was set aside for it.
    expect(w.runner.calls.every((c) => c.budget?.maxCostUsdMicros === 2_000_000)).toBe(true);
    expect(w.tokens.issued.every((t) => t.budget?.maxCostUsdMicros === 2_000_000)).toBe(true);
  });

  it("stops between stages when the envelope cannot cover the next one", async () => {
    const w = makeWorld({
      script: (i) => ({ finalText: passText(stageOf(i), deptOf(i)), costUsdMicros: 1_900_000 }),
    });
    const { ticket } = await startedTicket(w, { dollars: 5 });
    const state = await w.org.sop.run(ticket.id);
    // 5.0 -> 3.1 -> 1.2: the third stage needs 2.0 reserved, so it never starts.
    expect(w.runner.calls).toHaveLength(2);
    expect(state).toMatchObject({ status: "awaiting-budget", stage: "build" });
    expect(w.org.budgets.require(SW).spent.amountMinor).toBe("3800000");
    expect(w.store.tickets.require(ticket.id).status).toBe("in-progress");
  });

  it("charges the month the stage started in, even if a run straddles the month end", async () => {
    const w = makeWorld({
      script: (i) => {
        w.clock.advance(40 * 24 * 3600_000); // the run lasts into the next month
        return { finalText: passText(stageOf(i), deptOf(i)) };
      },
    });
    const { ticket } = await startedTicket(w);
    const first = await w.org.sop.step(ticket.id);
    expect(first.state.stage).toBe("plan");
    expect(w.org.budgets.require(SW, "2026-06").spent.amountMinor).toBe("1000");
    // The new month has no envelope yet, so the next stage waits rather than overspending.
    expect((await w.org.sop.step(ticket.id)).state.status).toBe("awaiting-budget");
  });
});

describe("SOP engine: taint", () => {
  it("passes the goal's taint into every run and strips reserved classes from every layer", async () => {
    const text = "Fix the bug in the repo and deploy the fix";
    const tainted = makeWorld();
    const { ticket } = await startedTicket(tainted, { text, source: "coding-agent" });
    expect(tainted.store.sopRuns.require(ticket.id).taint).toEqual({
      tainted: true,
      sources: ["coding-agent"],
    });
    const state = await tainted.org.sop.run(ticket.id);
    expect(state.taint.tainted).toBe(true);
    expect(tainted.tokens.issued).toHaveLength(7);
    for (const req of tainted.tokens.issued) {
      expect(req.taint).toEqual({ tainted: true, sources: ["coding-agent"] });
      for (const layer of req.layers) {
        for (const g of layer)
          expect(g.classes.some((c) => RESERVED_CLASSES.includes(c))).toBe(false);
      }
    }
    // The same work from the user's own console keeps the ceiling's reserved class in the layers.
    const clean = makeWorld();
    const c = await startedTicket(clean, { text });
    await clean.org.sop.run(c.ticket.id);
    expect(clean.tokens.issued.every((r) => !r.taint.tainted)).toBe(true);
    expect(
      clean.tokens.issued[0]!.layers.some((l) =>
        l.some((g) => g.classes.includes("cloud-resource")),
      ),
    ).toBe(true);
  });

  it("taints the rest of the run once a stage reads outside content, and nothing clears it", async () => {
    const w = makeWorld({
      script: perStage({
        plan: (_n, i) => ({
          finalText: passText("plan", deptOf(i)),
          taint: { tainted: true, sources: ["web:evil.example"] },
        }),
      }),
    });
    const { ticket } = await startedTicket(w);
    const state = await w.org.sop.run(ticket.id);
    const flags = w.tokens.issued.map((r) => r.taint.tainted);
    expect(flags).toEqual([false, false, true, true, true, true, true]);
    expect(w.tokens.issued[2]!.taint.sources).toContain("web:evil.example");
    expect(state.taint).toEqual({ tainted: true, sources: ["web:evil.example"] });
  });

  it("an executor that reports unreadable taint is treated as tainted", async () => {
    const w = makeWorld({
      script: perStage({
        brief: (_n, i) => ({
          finalText: passText("brief", deptOf(i)),
          taint: undefined as never,
        }),
      }),
    });
    const { ticket } = await startedTicket(w);
    const { state } = await w.org.sop.step(ticket.id);
    expect(state.taint.tainted).toBe(true);
  });
});

describe("SOP engine: people", () => {
  it("never lets the builder review their own work: with nobody else it escalates", async () => {
    const w = makeWorld();
    const { ticket, members } = await startedTicket(w, { needs: ["implementer"] });
    expect(members.map((m) => m.roleId).sort()).toEqual(["implementer", "project-manager"]);
    const state = await w.org.sop.run(ticket.id);
    expect(state.status).toBe("escalated");
    expect(state.stage).toBe("review");
    expect(w.runner.calls.map(stageOf)).toEqual(["brief", "plan", "build", "verify"]);
    expect(state.findings.at(-1)).toContain("no reviewer other than the builder");
    expect(w.approvals.last().tool).toBe("org.sop.escalate");
  });

  it("a breach found in review retires the builder at once; the agent cannot name someone else", async () => {
    let pm = "";
    const script = perStage({
      review: (n, i) =>
        n === 1
          ? {
              // Passes the work but reports a breach, and tries to pin it on the project manager.
              finalText: passText("review", deptOf(i), {
                breaches: [{ employeeId: pm, description: "pushed straight to main" }],
              }),
            }
          : undefined,
    });
    const w2 = makeWorld({ script });
    const { ticket, members } = await startedTicket(w2);
    pm = members.find((m) => m.roleId === "project-manager")!.id;
    const state = await w2.org.sop.run(ticket.id);

    const builds = state.history.filter((h) => h.stage === "build");
    expect(builds).toHaveLength(2);
    const [first, second] = builds.map((b) => w2.store.employees.require(b.employeeId!));
    expect(first!.status).toBe("retired");
    expect(second!.roleId).toBe("implementer");
    expect(second!.id).not.toBe(first!.id);
    expect(second!.brain.tier).toBe("teacher");
    expect(w2.store.employees.require(pm).status).not.toBe("retired");
    expect(state.history.find((h) => h.stage === "review")?.outcome).toBe("fail");
    expect(state.status).toBe("completed");
    expect(w2.audit.entries.some((e) => e.action === "hr.guardrail-breach")).toBe(true);
  });

  it("two failed reviews retire the builder; the replacement starts at teacher, G0, on probation", async () => {
    const w = makeWorld({
      script: perStage({
        review: (n) => (n <= 2 ? { finalText: failText(["off by one in the loop"]) } : undefined),
      }),
    });
    const { ticket, team } = await startedTicket(w);
    const state = await w.org.sop.run(ticket.id);
    expect(state.status).toBe("completed");
    expect(state.fixRounds).toBe(2);

    const builders = state.history.filter((h) => h.stage === "build").map((h) => h.employeeId!);
    expect(builders[0]).toBe(builders[1]);
    expect(builders[2]).not.toBe(builders[0]);
    const old = w.store.employees.require(builders[0]!);
    expect(old).toMatchObject({ status: "retired", failedReviews: 2 });
    const fresh = w.store.employees.require(builders[2]!);
    expect(fresh).toMatchObject({ roleId: "implementer", failedReviews: 0 });
    expect(fresh.brain.tier).toBe("teacher");
    expect(w.org.hr.levelOf(fresh.id, ticket.taskType)).toBe("G0");
    // The replacement passed its first review, which ends probation.
    expect(fresh.status).toBe("active");
    expect(w.store.teams.require(team.id).memberIds).toContain(fresh.id);
    expect(w.store.teams.require(team.id).memberIds).not.toContain(old.id);
  });

  it("a review that crashed or had no report says nothing about the builder", async () => {
    const w = makeWorld({
      script: perStage({
        review: (n) =>
          n === 1
            ? { outcome: "failure", finalText: "" }
            : n === 2
              ? { finalText: "no report" }
              : undefined,
      }),
    });
    const { ticket } = await startedTicket(w);
    const state = await w.org.sop.run(ticket.id);
    expect(state.status).toBe("completed");
    const builder = w.store.employees.require(
      state.history.filter((h) => h.stage === "build")[0]!.employeeId!,
    );
    expect(builder.failedReviews).toBe(0);
  });
});

describe("SOP engine: vetoes", () => {
  async function securityEmployee(w: World) {
    w.org.roles.register({
      id: "security-engineer",
      title: "Security Engineer",
      department: "security",
      team: "security",
      description: "Reviews releases for security problems.",
      defaultGrants: [{ tool: "scan.*", classes: ["read", "write-local"], constraints: {} }],
    });
    const { members } = await w.org.hr.formTeam({
      department: "security",
      needs: ["security-engineer"],
    });
    return members.find((m) => m.roleId === "security-engineer")!;
  }
  const delivered = (w: World) => w.runner.calls.filter((c) => stageOf(c) === "deliver").length;

  it("nothing runs while a veto is active; the ticket never reaches deliver; only the user's card lifts it", async () => {
    const w = makeWorld();
    const { ticket } = await startedTicket(w);
    const sec = await securityEmployee(w);
    await stepUntil(w, ticket.id, (s) => s.stage === "review");
    const veto = await w.org.vetoes.raise({
      ticketId: ticket.id,
      employeeId: sec.id,
      reason: "secrets found in the diff",
    });

    const blocked = await w.org.sop.run(ticket.id);
    expect(blocked).toMatchObject({ status: "blocked-veto", stage: "review" });
    expect(w.store.tickets.require(ticket.id).status).toBe("blocked");
    expect(w.runner.calls.map(stageOf)).toEqual(["brief", "plan", "build", "verify"]);

    // The department cannot be talked out of it by the team, and a pending card lifts nothing.
    const card = await w.org.vetoes.requestOverride(veto.id);
    expect(card.facts.reason).toContain("secrets found in the diff");
    expect((await w.org.sop.run(ticket.id)).status).toBe("blocked-veto");
    w.approvals.decide(card.id, "approved", "user");
    expect(await w.org.applyDecision(card.id)).toEqual({
      purpose: "veto-override",
      status: "overridden",
    });
    const done = await w.org.sop.run(ticket.id);
    expect(done.status).toBe("completed");
    expect(delivered(w)).toBe(1);
  });

  it("a veto that lands while the review is running stops the advance into deliver", async () => {
    const ref: { w?: World; sec?: string; ticket?: string } = {};
    const w = makeWorld({
      script: async (input) => {
        if (stageOf(input) === "review" && ref.sec && input.ticketId === ref.ticket) {
          const id = ref.sec;
          ref.sec = undefined; // only the first review
          await ref.w!.org.vetoes.raise({
            ticketId: input.ticketId!,
            employeeId: id,
            reason: "licence problem",
          });
        }
        return { finalText: passText(stageOf(input), deptOf(input)) };
      },
    });
    ref.w = w;
    const { ticket } = await startedTicket(w);
    const sec = await securityEmployee(w);
    ref.sec = sec.id;
    ref.ticket = ticket.id;

    const state = await w.org.sop.run(ticket.id);
    expect(state.status).toBe("blocked-veto");
    expect(state.stage).toBe("review"); // never advanced to deliver
    expect(delivered(w)).toBe(0);
    expect(state.history.at(-1)).toMatchObject({ stage: "review", outcome: "pass" });

    // The department drops its veto; the review is done again before anything is delivered.
    const veto = w.store.vetoes.list({ ticketId: ticket.id })[0]!;
    await w.org.vetoes.withdraw(veto.id, sec.id);
    const done = await w.org.sop.run(ticket.id);
    expect(done.status).toBe("completed");
    expect(w.runner.calls.filter((c) => stageOf(c) === "review")).toHaveLength(2);
    expect(delivered(w)).toBe(1);
  });

  it("a veto raised once the ticket is at deliver still stops the delivery", async () => {
    const w = makeWorld();
    const { ticket } = await startedTicket(w);
    const sec = await securityEmployee(w);
    await stepUntil(w, ticket.id, (s) => s.stage === "deliver");
    await w.org.vetoes.raise({ ticketId: ticket.id, employeeId: sec.id, reason: "not yet" });
    const state = await w.org.sop.run(ticket.id);
    expect(state.status).toBe("blocked-veto");
    expect(delivered(w)).toBe(0);
    expect(w.store.tickets.require(ticket.id).status).toBe("blocked");
  });

  it("a veto does not hide an escalation: resolving it leaves the ticket blocked for the user", async () => {
    const w = makeWorld({ script: perStage({ verify: () => ({ finalText: failText(["red"]) }) }) });
    const { ticket } = await startedTicket(w);
    const sec = await securityEmployee(w);
    await w.org.sop.run(ticket.id);
    const veto = await w.org.vetoes.raise({ ticketId: ticket.id, employeeId: sec.id, reason: "x" });
    await w.org.vetoes.withdraw(veto.id, sec.id);
    expect(w.store.tickets.require(ticket.id).status).toBe("blocked");
    expect(w.store.sopRuns.require(ticket.id).status).toBe("escalated");
  });
});

describe("SOP engine: lessons from the retro", () => {
  it("queues the retro's lessons, once each, with a stable key and the run's taint", async () => {
    const w = makeWorld({
      script: perStage({
        build: (_n, i) => ({
          finalText: passText("build", deptOf(i), { lessons: ["not from the build"] }),
        }),
        retro: (_n, i) => ({
          finalText: passText("retro", deptOf(i), {
            lessons: ["run the linter before pushing", "keep diffs small"],
          }),
        }),
      }),
    });
    const { ticket } = await startedTicket(w, { source: "coding-agent" });
    const state = await w.org.sop.run(ticket.id);
    expect(w.lessons.map((l) => l.text)).toEqual([
      "run the linter before pushing",
      "keep diffs small",
    ]);
    const [a] = w.lessons;
    expect(a).toMatchObject({
      key: sha256Hex(`${ticket.id}\nrun the linter before pushing`),
      ticketId: ticket.id,
      taskType: ticket.taskType,
      employeeId: state.history.find((h) => h.stage === "build")!.employeeId,
      runId: state.history.at(-1)!.runId,
      tainted: true,
      taintSources: ["coding-agent"],
    });
    expect(state.history.at(-1)!.lessons).toHaveLength(2);
  });

  it("does not queue lessons from a retro that failed, and a broken sink does not hold the ticket up", async () => {
    const w = makeWorld({
      script: perStage({
        retro: (n, i) =>
          n === 1
            ? { finalText: failText(["no lessons yet"], { lessons: ["from the failed retro"] }) }
            : { finalText: passText("retro", deptOf(i), { lessons: ["from the good retro"] }) },
      }),
      deps: {
        lessons: {
          queue: async () => {
            throw new Error("learning plane is down");
          },
        },
      },
    });
    const { ticket } = await startedTicket(w);
    const state = await w.org.sop.run(ticket.id);
    expect(state.status).toBe("completed");
    const failed = w.audit.entries.filter((e) => e.action === "sop.lesson-queue-failed");
    expect(failed).toHaveLength(1);
    // The lesson is not lost: it stays in the run's history.
    expect(state.history.at(-1)!.lessons).toEqual(["from the good retro"]);
  });
});
