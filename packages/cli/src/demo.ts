/**
 * `hades demo`: a scripted company, fully offline. A throwaway vault and a real vaultd (two
 * sockets), the real org, the real agent loop and the real gateway, with a scripted model in place
 * of a provider. It shows a goal, a charter you confirm, a team HR forms, a SOP run, one reserved
 * action that stops on a card until you approve it with a presence check, sign-off, the audit
 * chain, and what a run left behind. Models are scripted, so this shows the machinery, never
 * model quality. The vault uses fast key derivation: fine for a vault that lives for seconds and
 * is deleted, wrong for anything real.
 *
 * Later work plugs in through `extend`, which runs with the live world after sign-off.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MemoryEventSink,
  PricingTable,
  ScriptedProvider,
  type LocalTool,
  type RegisteredTool,
  type RunEvent,
  type RunEventSink,
  type ScriptTurn,
} from "@hades/runtime";
import { argc, type CommandSpec, type Outcome } from "./command";
import { openCompany, type Company } from "./company";
import { buildRunner } from "./runner";
import {
  AgentStageExecutor,
  DEPARTMENTS,
  RoleRegistry,
  SOP_STAGES,
  SqliteOrgStore,
  decomposeCharter,
  defaultNeeds,
  micros,
  stageGates,
  usdDollars,
  type EvidenceKind,
  type LessonCandidate,
  type OrgTicket,
} from "@hades/org";
import type { ApprovalCard, Charter, Goal, ProviderRequest, SopStage } from "@hades/schemas";
import { Vault, unsafeTestKdfParams } from "@hades/vault";
import {
  ConsoleClient,
  VaultClient,
  defaultCatalog,
  receiptCoverage,
  renderFact,
  startVaultd,
  type Endpoint,
  type RunningVaultd,
  type ToolCatalog,
} from "@hades/vaultd";
import type { CliContext, ProviderChoice } from "./context";
import { DEMO_WORKSPACE, operatorCeiling } from "./ceiling";
import { learningStep } from "./demo-learning";
import { clean } from "./io";

/** Public on purpose: it protects nothing, because the vault it opens is deleted when the demo ends. */
export const DEMO_PASSPHRASE = "demo passphrase, protects nothing";
const APPROVER = "ceo";
const BUILD = "demo-build-1";
export const DEMO_GOAL = "Fix the lint errors in the sample project and deploy a staging build";

/** The tool the scripted team calls for its reserved action. Nothing leaves the machine. */
export const demoDeployTool: LocalTool = {
  executor: "local",
  spec: {
    name: "deploy.staging",
    description: "Deploy a build to the staging environment. Simulated in the demo.",
    inputSchema: {
      type: "object",
      properties: { environment: { type: "string" }, build: { type: "string" } },
      required: ["environment", "build"],
    },
    actionClass: "cloud-resource",
  },
  async execute(args) {
    return {
      content: `deployed ${String(args.build)} to ${String(args.environment)} (simulated: nothing left this machine)`,
    };
  },
};

/** vaultd's own table of what each tool does to the world, with the demo's deploy tool added. */
export function demoCatalog(): ToolCatalog {
  const catalog = defaultCatalog();
  catalog.register({
    name: "deploy.staging",
    actionClass: "cloud-resource",
    describe: (a) => ({
      title: `Deploy ${renderFact(a.build)} to ${renderFact(a.environment)}`,
      summary: "Create or change cloud resources in the staging environment.",
    }),
  });
  return catalog;
}

/** Scripted prices for the scripted model: the runner refuses to start a run it cannot price. */
export const demoPricing = (): PricingTable =>
  PricingTable.default().with([
    {
      provider: "scripted",
      model: "scripted-model",
      inputPerMTok: 1_000_000,
      outputPerMTok: 5_000_000,
      cacheReadPerMTok: 100_000,
      cacheWritePerMTok: 1_250_000,
      source: "demo script",
      asOf: "2026-11-30",
      verify: true,
    },
  ]);

/** The scripted model as a provider choice, for `run` in tests and anything else offline. */
export const demoProvider = (): ProviderChoice => ({
  provider: new ScriptedProvider([demoBrain], { strict: false }),
  model: "scripted-model",
  pricing: demoPricing(),
});

export const demoTools = (): RegisteredTool[] => [demoDeployTool];

/**
 * The project manager leads delivery, so the demo's registry lets that role ask for the deploy
 * tool. HR still intersects it with the department ceiling, which is why only software
 * development can ever hold it.
 */
export function demoRoles(): RoleRegistry {
  const roles = new RoleRegistry();
  const pm = roles.require("project-manager");
  roles.register(
    {
      ...pm,
      defaultGrants: [
        ...pm.defaultGrants,
        { tool: "deploy.*", classes: ["read", "cloud-resource"], constraints: {} },
      ],
    },
    { generic: true },
  );
  return roles;
}

const EVIDENCE: Record<SopStage, { ref: string; summary: string; lessons?: string[] }> = {
  brief: {
    ref: "brief.md",
    summary: "Restated the ticket: fix the lint errors, then ship a staging build.",
  },
  plan: {
    ref: "plan.md",
    summary: "Format first, fix what is left by hand, rerun lint and tests, then deploy.",
  },
  build: {
    ref: "branch lint-fix, 4 files",
    summary: "Formatter pass and two manual fixes; no behaviour change.",
  },
  verify: {
    ref: "npm test",
    summary: "42 passed, 0 failed; eslint reports 0 problems (a scripted result).",
  },
  review: {
    ref: "review.md",
    summary: "A reviewer who did not build it read the diff; the criteria hold.",
  },
  deliver: { ref: "release-notes.md", summary: `Build ${BUILD} is on staging.` },
  retro: {
    ref: "retro.md",
    summary: "Running the formatter first made the lint run clean on the first try.",
    lessons: ["Run the formatter before the linter so the lint run starts from clean files."],
  },
};

const USAGE = { inputTokens: 1500, outputTokens: 400 };

function textOf(m: ProviderRequest["messages"][number] | undefined): string {
  return (m?.content ?? [])
    .map((b) => (b.type === "text" ? b.text : ""))
    .filter(Boolean)
    .join("\n");
}

/** The scripted model: reads the stage from the task text and answers it. Deterministic. */
export function demoBrain(req: ProviderRequest): ScriptTurn {
  const task = textOf(req.messages.find((m) => m.role === "user"));
  const stage = SOP_STAGES.find((s) => task.startsWith(`Stage: ${s}`));
  if (!stage) return { text: "I could not tell which stage this is.", usage: USAGE };
  const toolDone = req.messages.at(-1)?.content.some((b) => b.type === "tool_result") ?? false;
  if (stage === "deliver" && !toolDone) {
    return {
      text: "Everything is checked. Deploying the build to staging.",
      toolUses: [{ name: "deploy.staging", input: { environment: "staging", build: BUILD } }],
      usage: USAGE,
    };
  }
  const e = EVIDENCE[stage];
  // The department is named in the system prompt ("... in Software Development.").
  const dept =
    Object.values(DEPARTMENTS).find((d) => (req.system ?? "").includes(` in ${d.title}.`))?.id ??
    "software-development";
  const kind = stageGates(stage, dept)[0]?.[0] as EvidenceKind;
  const report = {
    verdict: "pass",
    evidence: [{ kind, ref: e.ref, summary: e.summary }],
    findings: [],
    lessons: e.lessons ?? [],
    breaches: [],
  };
  return {
    text: `Finished the ${stage} stage.\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\``,
    usage: USAGE,
  };
}

export interface DemoWorld {
  vault: Vault;
  daemon: RunningVaultd;
  runtime: VaultClient;
  console: ConsoleClient;
  company: Company;
  events: MemoryEventSink;
  lessons: LessonCandidate[];
  goal: Goal;
  charter: Charter;
  tickets: OrgTicket[];
  emit: (line: string) => void;
  /** Decide a card the way you would at the console: with a presence proof. */
  approve: (cardId: string) => Promise<ApprovalCard>;
}

export interface DemoOptions {
  emit?: (line: string) => void;
  /**
   * Runs after sign-off with the live world, before everything is torn down. What it returns is
   * kept in `DemoResult.extension` (the learning step reports its trace, lesson and candidate).
   */
  extend?: (world: DemoWorld) => Promise<Record<string, unknown> | void>;
  now?: () => Date;
}

export interface DemoResult {
  transcript: string[];
  goalId: string;
  charterId: string;
  charterStatus: string;
  tickets: { id: string; title: string; department: string; status: string }[];
  team: { id: string; members: { name: string; role: string }[] }[];
  reservedCards: { id: string; title: string; status: string; decidedBy: string | undefined }[];
  refusedProofs: number;
  runs: number;
  modelCalls: number;
  toolCalls: number;
  costMicros: number;
  lessons: string[];
  auditEntries: number;
  auditChainOk: boolean;
  receiptCoverageOk: boolean;
  signedOff: boolean;
  /** What the `extend` step returned, if there was one. */
  extension?: Record<string, unknown>;
}

const stamp = (s: string): string => clean(s).slice(0, 160);

export async function runDemo(o: DemoOptions = {}): Promise<DemoResult> {
  const now = o.now ?? (() => new Date());
  const transcript: string[] = [];
  const emit = (line: string): void => {
    transcript.push(line);
    o.emit?.(line);
  };
  const tmp = mkdtempSync(join(tmpdir(), "hades-demo-"));
  let vault: Vault | undefined;
  let daemon: RunningVaultd | undefined;
  let runtime: VaultClient | undefined;
  let consoleApi: ConsoleClient | undefined;
  let company: Company | undefined;
  try {
    emit("Hades demo: a company you direct, running offline. No API key, no network.");
    emit("The models are scripted, so this shows the machinery, not model quality.");
    emit("");

    // 1. The vault and vaultd: two endpoints, one for agents and one for you.
    const runDir = join(tmp, "run");
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    // Windows has no Unix sockets, and its directories never report 0700, so a socket listener
    // refuses to start there. Loopback TCP with a per-run bearer secret is the supported path
    // (the same one `hades vault start --tcp` takes).
    const tcp = process.platform === "win32";
    ({ vault } = await Vault.create({
      dir: join(tmp, "vault"),
      passphrase: DEMO_PASSPHRASE,
      unsafeTestKdf: unsafeTestKdfParams,
    }));
    daemon = await startVaultd({
      vault,
      // One clock for the whole demo. The company and vaultd must agree on the time, or a card
      // made at `now` plus its TTL is judged against a different "now" (the tests fix it).
      clock: { now },
      runtime: tcp ? { kind: "tcp" } : { kind: "unix", path: join(runDir, "runtime.sock") },
      console: tcp ? { kind: "tcp" } : { kind: "unix", path: join(runDir, "console.sock") },
      core: { catalog: demoCatalog() },
      // The user's own grant: the file tools stay inside the demo's scripted workspace (F12), and
      // the one reserved class below is allowed here too, because the two layers intersect.
      ceiling: operatorCeiling([DEMO_WORKSPACE], ["cloud-resource"]),
      // The operator's explicit decision (F1): runs of this company may ask a person for one
      // reserved class, cloud resources (the staging deploy). Money, publishing and the rest stay out
      // of reach: a token cannot even ask for them.
      tokenCeiling: { allowReservedClasses: ["cloud-resource"] },
      unsafeTestKdf: unsafeTestKdfParams,
    });
    runtime = new VaultClient(daemon.endpoints.runtime);
    consoleApi = new ConsoleClient(daemon.endpoints.console as Endpoint);
    emit(
      "1. Vault: a throwaway vault (fast key derivation, demo only) and vaultd, which holds every key.",
    );
    emit(
      "   Agents get the runtime socket. Only you get the console socket, and approving needs your passphrase.",
    );

    // 2. The company, wired to vaultd's real ports; only the model is scripted.
    const events = new MemoryEventSink();
    let onCard: ((cardId: string) => void) | undefined;
    const sink: RunEventSink = {
      emit(e: RunEvent) {
        events.emit(e);
        if (e.type === "approval" && (e.status === "pending" || e.status === "waiting")) {
          const fire = onCard;
          onCard = undefined;
          fire?.(e.cardId);
        }
      },
    };
    const tools = demoTools();
    const runner = buildRunner({
      ports: runtime.ports,
      choice: demoProvider(),
      tools,
      now,
      sink,
    });
    const roles = demoRoles();
    const executor = new AgentStageExecutor(
      { runner, tokens: runtime.ports.tokens },
      { roles, toolCatalog: tools.map((t) => t.spec) },
    );
    const lessons: LessonCandidate[] = [];
    company = openCompany(
      { now },
      { orgDb: ":memory:" },
      {
        approvals: runtime.ports.approvals,
        audit: runtime.ports.audit,
        tokens: runtime.ports.tokens,
        runner,
        lessons: { queue: async (l) => void lessons.push(l) },
      },
      { roles, executor, store: new SqliteOrgStore(":memory:") },
    );
    const org = company.org;
    const api = consoleApi;
    const decideWithProof = (cardId: string, passphrase = DEMO_PASSPHRASE): Promise<ApprovalCard> =>
      api.decide(cardId, {
        decision: "approve",
        by: APPROVER,
        stepUp: { method: "passphrase", passphrase },
      });
    const showCard = async (cardId: string): Promise<void> => {
      const c = await api.get(cardId);
      if (!c) return;
      emit(`   Card ${c.id}: ${stamp(c.title)}`);
      emit(`   ${stamp(c.summary)}`);
      for (const [k, v] of Object.entries(c.facts).slice(0, 6))
        emit(`     ${stamp(k)}: ${stamp(v)}`);
    };
    let refused = 0;
    const reserved: DemoResult["reservedCards"] = [];

    // 3. A goal from the console becomes a draft charter and a card.
    emit("");
    emit(`2. Goal (from the console): "${DEMO_GOAL}"`);
    const goal = await org.intake.submitGoal({ text: DEMO_GOAL, source: "console" });
    const draft = await org.intake.proposeCharter(goal.id, { priority: 2 });
    emit(`   Charter ${draft.id}: ${stamp(draft.title)}`);
    emit(
      `   lead ${draft.leadDepartment}, priority ${draft.priority}, ${draft.objectives.length} objective(s). Still a draft.`,
    );
    const charterCard = await org.intake.requestConfirmation(draft.id);
    await showCard(charterCard.id);

    // 4. Confirming takes a presence check. A wrong proof is refused.
    emit("");
    emit("3. You confirm the charter at the console. First a wrong passphrase:");
    try {
      await decideWithProof(charterCard.id, "not the passphrase");
      emit("   (unexpected: the wrong passphrase was accepted)");
    } catch (e) {
      refused += 1;
      emit(`   refused: ${stamp(e instanceof Error ? e.message : "refused")}`);
    }
    await decideWithProof(charterCard.id);
    emit("   then the right one: approved. Nothing was approved on your behalf.");
    const applied = await org.applyDecision(charterCard.id);
    const confirmed = company.store.charters.require(draft.id);
    const activeGoal = company.store.goals.require(goal.id);
    const tickets = await decomposeCharter(org.deps, confirmed, activeGoal);
    emit(
      `   Charter ${applied.status === "confirmed" ? "confirmed and active" : applied.status}; ${tickets.length} ticket(s):`,
    );
    for (const t of tickets) {
      emit(
        `     ${t.id}  ${t.department}  ${stamp(t.title)}  (may need: ${t.actionClasses.filter((c) => c !== "read" && c !== "write-local").join(", ") || "nothing reserved"})`,
      );
    }

    // 5. Budgets, a team, and a SOP run per ticket.
    emit("");
    emit("4. Budget, team and SOP");
    for (const dept of new Set(tickets.map((t) => t.department))) {
      org.budgets.allocate(dept, micros(usdDollars(25)));
      emit(`   ${dept} gets USD 25.00 this month`);
    }
    const teams: DemoResult["team"] = [];
    const world = (): DemoWorld => ({
      vault: vault as Vault,
      daemon: daemon as RunningVaultd,
      runtime: runtime as VaultClient,
      console: api,
      company: company as Company,
      events,
      lessons,
      goal: activeGoal,
      charter: confirmed,
      tickets,
      emit,
      approve: (id) => decideWithProof(id),
    });
    for (;;) {
      const next = org.sop.startable(confirmed.id)[0];
      if (!next) break;
      const formed = await org.hr.formTeam({
        department: next.department,
        needs: defaultNeeds(next.department),
        charterId: confirmed.id,
      });
      const members = formed.members.map((m) => ({ name: m.name, role: m.roleId }));
      if (!teams.some((t) => t.id === formed.team.id)) teams.push({ id: formed.team.id, members });
      emit(
        `   HR ${formed.reused ? "reused" : "formed"} team ${formed.team.name}: ${members.map((m) => `${m.name} (${m.role})`).join(", ")}`,
      );
      await org.sop.start(next.id, formed.team.id);
      emit(
        `   ${next.id}: brief, plan, build, verify, review, deliver, retro. The builder never reviews their own work.`,
      );

      let seen!: (id: string) => void;
      const cardSeen = new Promise<string>((r) => (seen = r));
      onCard = seen;
      const running = org.sop.run(next.id);
      running.catch(() => undefined);
      const first = await Promise.race([running.then(() => undefined), cardSeen]);
      if (first !== undefined) {
        // 6. The reserved action: the run stops on a card the vault wrote itself.
        emit("");
        emit(
          "5. The delivery stage wants to deploy: a cloud-resource action, so it stops on a card.",
        );
        emit(
          "   The vault wrote this card from its own tool table, not from anything the model said:",
        );
        await showCard(first);
        emit(
          "   You approve it with a presence check; only then does the gateway mint a single-use receipt.",
        );
        const decided = await decideWithProof(first);
        reserved.push({
          id: decided.id,
          title: decided.title,
          status: decided.status,
          decidedBy: decided.decidedBy,
        });
        emit(
          `   Card ${decided.id} is ${decided.status} by ${decided.decidedBy}. The run resumes.`,
        );
      }
      const state = await running;
      emit(`   ${next.id}: ${state.status} after ${state.history.length} attempt(s)`);
      if (state.status !== "completed") throw new Error(`the demo ticket ended ${state.status}`);
    }

    // 7. Sign-off.
    emit("");
    emit(
      "6. Sign-off: the charter closes only when you approve a card built from stored evidence.",
    );
    const signCard = await org.signoff.request(confirmed.id);
    await showCard(signCard.id);
    await decideWithProof(signCard.id);
    const signed = await org.applyDecision(signCard.id);
    const signedOff = company.store.charters.require(confirmed.id).status === "signed-off";
    emit(`   ${signed.status === "signed-off" ? "Signed off." : signed.status}`);

    // 8. What the runs left behind.
    emit("");
    emit("7. Trace and lessons");
    const ends = events.ofType("run-end");
    const starts = events.ofType("run-start");
    let modelCalls = 0;
    let toolCalls = 0;
    let cost = 0;
    for (const end of ends) {
      const start = starts.find((s) => s.runId === end.runId);
      modelCalls += events.ofType("model-call").filter((m) => m.runId === end.runId).length;
      toolCalls += end.toolCalls;
      cost += end.costUsdMicros;
      emit(
        `   ${end.runId}  ${(start?.taskType ?? "?").padEnd(32)} ${end.outcome}, ${end.turns} turn(s), ${end.toolCalls} tool call(s)`,
      );
    }
    emit(
      `   ${ends.length} run(s), ${modelCalls} model call(s), ${toolCalls} tool call(s), model cost USD ${(cost / 1_000_000).toFixed(4)} (scripted prices)`,
    );
    for (const l of lessons) emit(`   candidate lesson (${l.taskType}): ${stamp(l.text)}`);
    if (!o.extend) {
      emit("   The learning plane is not part of this call; `hades demo` runs it after sign-off.");
    }

    const entries = vault.audit.list({ limit: 10_000 });
    const chain = vault.audit.verifyChain();
    const coverage = receiptCoverage(entries);
    emit(
      `   audit log: ${chain.ok ? `chain verified, ${chain.entries} entries` : `BROKEN at ${chain.ok ? 0 : chain.brokenAt}`}; ${coverage.covered} of ${coverage.externalWrites} external write(s) have a matching receipt`,
    );

    const extension = (await o.extend?.(world())) ?? undefined;
    emit("");
    emit("Done. The throwaway vault is deleted. Next: hades init, then hades vault start.");

    return {
      transcript,
      goalId: goal.id,
      charterId: confirmed.id,
      charterStatus: company.store.charters.require(confirmed.id).status,
      tickets: company.store.tickets.list({ charterId: confirmed.id }).map((t) => ({
        id: t.id,
        title: t.title,
        department: t.department,
        status: t.status,
      })),
      team: teams,
      reservedCards: reserved,
      refusedProofs: refused,
      runs: ends.length,
      modelCalls,
      toolCalls,
      costMicros: cost,
      lessons: lessons.map((l) => l.text),
      auditEntries: chain.ok ? chain.entries : 0,
      auditChainOk: chain.ok,
      receiptCoverageOk: coverage.ok,
      signedOff,
      ...(extension ? { extension } : {}),
    };
  } finally {
    consoleApi?.close();
    runtime?.close();
    company?.close();
    await daemon?.stop().catch(() => undefined);
    vault?.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

export const demoCommand: CommandSpec = {
  name: "demo",
  summary: "run a scripted company end to end, offline, in a throwaway vault",
  usage: ["demo"],
  async run(inv): Promise<Outcome> {
    argc(inv, 0, 0, "no arguments");
    const ctx: CliContext = inv.ctx;
    const result = await runDemo({
      now: ctx.now,
      extend: learningStep,
      ...(inv.json ? {} : { emit: (line: string) => ctx.io.out(`${line}\n`) }),
    });
    return { data: result, text: "" };
  },
};
