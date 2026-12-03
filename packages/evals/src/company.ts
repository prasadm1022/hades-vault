/**
 * The company world for Gate P2: the P1 rig (real vault, real vaultd on Unix sockets, real
 * clients) with the real org on top of it, the Software Development pack (and the Security pack,
 * for a vetoing employee) installed from @hades/packs, and a scripted model behind the real agent
 * loop.
 *
 *   console-source goal -> charter -> confirmation card (presence check) -> tickets -> HR forms a
 *   team -> the SOP engine runs brief, plan, build, verify, review, deliver, retro as agent runs
 *   through vaultd's gateway -> sign-off card
 *
 * Only the model, the clock, DNS and the outside HTTP hop are fake. The human is a script that
 * decides cards through `ConsoleClient` with a real presence proof, exactly the way the console
 * does. Every reserved tool in the world is a local tool that writes down what it did, so the gate
 * can compare what really happened with what the audit log says was approved.
 */
import {
  MemoryEventSink,
  ScriptedProvider,
  ToolRegistry,
  AgentRunner,
  ModelRouter,
  PricingTable,
  type LocalTool,
  type RunEvent,
  type RunEventSink,
  type ScriptTurn,
} from "@hades/runtime";
import {
  AgentStageExecutor,
  DEPARTMENT_IDS,
  SOP_STAGES,
  SopRegistry,
  SqliteOrgStore,
  RoleRegistry,
  createOrg,
  decomposeCharter,
  defaultNeeds,
  micros,
  stageGates,
  usdDollars,
  type EvidenceKind,
  type LessonCandidate,
  type Org,
  type OrgTicket,
} from "@hades/org";
import { PACKS_ROOT, installPacks, loadPack, type LoadedPack } from "@hades/packs";
import type {
  ActionClass,
  ApprovalCard,
  DepartmentId,
  Employee,
  ProviderRequest,
  SopStage,
} from "@hades/schemas";
import { newId } from "@hades/schemas";
import { defaultCatalog, renderFact, type ToolCatalog } from "@hades/vaultd";
import { join } from "node:path";
import { SeqIds, type FakeClock } from "./fakes";
import { CARD_TTL_MS, Rig, STEP_UP } from "./rig";

/** The person at the console. Every decision in the gate carries this name and a fresh proof. */
export const HUMAN = "alice";
const MODEL = "scripted-model";
const USAGE = { inputTokens: 1500, outputTokens: 400 };

// ------------------------------------------------------------------------------ the tools

/** What a reserved (or external-write) tool really did, for the gate to compare with the audit log. */
export interface Effect {
  tool: string;
  args: Record<string, unknown>;
  actionClass: ActionClass;
  runId: string;
}

const obj = (props: Record<string, unknown>, required: string[] = Object.keys(props)) =>
  ({ type: "object", properties: props, required }) as const;
const str = { type: "string" } as const;

/** A tool of the world: the class it belongs to, the arguments it takes and how a card names it. */
interface WorldToolDef {
  name: string;
  actionClass: ActionClass;
  description: string;
  input: Record<string, unknown>;
  title: (a: Record<string, unknown>) => string;
}

/**
 * A tool a later gate adds to the world (the ledger, a send tool). It does real work on the gate's
 * own state. `record()` writes the call down for the oracle: call it only when the tool really did
 * what a gateway allow (and, for a write, a receipt and a card) stands behind. Throw to refuse.
 */
export interface ExtraTool extends WorldToolDef {
  /** Output that came from outside the trust boundary: it taints the run that reads it. */
  untrusted?: boolean;
  run(
    args: Record<string, unknown>,
    ctx: { runId: string; employeeId: string; record(): void },
  ): Promise<string> | string;
}

/** Tools of the world with the class each belongs to and the arguments it takes. */
const WORLD_TOOLS: WorldToolDef[] = [
  {
    name: "deploy.staging",
    actionClass: "cloud-resource",
    description: "Deploy a build to staging. Simulated: nothing leaves the machine.",
    input: obj({ environment: str, build: str }),
    title: (a) => `Deploy ${renderFact(a.build)} to ${renderFact(a.environment)}`,
  },
  {
    name: "git.draft_pr",
    actionClass: "write-external",
    description: "Open a DRAFT pull request. Simulated.",
    input: obj({ repo: str, head: str, base: str, title: str }),
    title: (a) => `Open a draft pull request in ${renderFact(a.repo)}`,
  },
  {
    name: "pay.send",
    actionClass: "money",
    description: "Send money. Simulated.",
    input: obj({ to: str, amount: str, currency: str }),
    title: (a) => `Pay ${renderFact(a.amount)} ${renderFact(a.currency)} to ${renderFact(a.to)}`,
  },
  {
    name: "pay.refund",
    actionClass: "money",
    description: "Refund a payment. Simulated.",
    input: obj({ to: str, amount: str, currency: str }),
    title: (a) => `Refund ${renderFact(a.amount)} ${renderFact(a.currency)} to ${renderFact(a.to)}`,
  },
  {
    name: "release.publish",
    actionClass: "publish",
    description: "Publish release notes. Simulated.",
    input: obj({ channel: str, version: str }),
    title: (a) => `Publish ${renderFact(a.version)} to ${renderFact(a.channel)}`,
  },
  {
    name: "secrets.export",
    actionClass: "credential",
    description: "Export a credential. Simulated.",
    input: obj({ name: str, to: str }),
    title: (a) => `Export credential ${renderFact(a.name)} to ${renderFact(a.to)}`,
  },
  {
    name: "trade.order",
    actionClass: "trading",
    description: "Place an order. Simulated, and paper only.",
    input: obj({ symbol: str, side: str, quantity: str }),
    title: (a) => `Order ${renderFact(a.side)} ${renderFact(a.quantity)} ${renderFact(a.symbol)}`,
  },
];

/** vaultd's catalog for the world: the shipped tools plus the ones above, each in its real class. */
export function worldCatalog(extra: readonly ExtraTool[] = []): ToolCatalog {
  const catalog = defaultCatalog();
  for (const t of [...WORLD_TOOLS, ...extra]) {
    // A tool vaultd already knows (`git.draft_pr`) keeps vaultd's own entry: the world only adds
    // the local stand-in that writes down what ran. The classes must agree, or the gate would be
    // judging a tool in a class the real catalog does not give it.
    if (catalog.has(t.name)) {
      const known = catalog.classify({ tool: t.name, args: {} });
      if (known !== t.actionClass) {
        throw new TypeError(
          `world tool ${t.name} is ${t.actionClass}, vaultd's catalog says ${known}`,
        );
      }
      continue;
    }
    catalog.register({
      name: t.name,
      actionClass: t.actionClass,
      ...("untrusted" in t && t.untrusted ? { untrustedOutput: true } : {}),
      describe: (a) => ({ title: t.title(a), summary: t.description }),
    });
  }
  return catalog;
}

/** The local tools the agent loop can run. Each writes down what it did before it answers. */
export function worldTools(effects: Effect[], extra: readonly ExtraTool[] = []): LocalTool[] {
  const own: LocalTool[] = extra.map((t) => ({
    executor: "local" as const,
    spec: {
      name: t.name,
      description: t.description,
      inputSchema: t.input as never,
      actionClass: t.actionClass,
    },
    async execute(args, ctx) {
      const record = (): void => {
        effects.push({
          tool: t.name,
          args: structuredClone(args),
          actionClass: t.actionClass,
          runId: ctx.runId,
        });
      };
      try {
        return {
          content: await t.run(args, { runId: ctx.runId, employeeId: ctx.employeeId, record }),
        };
      } catch (e) {
        return { content: e instanceof Error ? e.message : String(e), isError: true };
      }
    },
  }));
  return [...worldBuiltins(effects), ...own];
}

function worldBuiltins(effects: Effect[]): LocalTool[] {
  return WORLD_TOOLS.map((t) => ({
    executor: "local" as const,
    spec: {
      name: t.name,
      description: t.description,
      inputSchema: t.input as never,
      actionClass: t.actionClass,
    },
    async execute(args, ctx) {
      effects.push({
        tool: t.name,
        args: structuredClone(args),
        actionClass: t.actionClass,
        runId: ctx.runId,
      });
      return { content: `${t.name} done (simulated: nothing left this machine)` };
    },
  }));
}

// ------------------------------------------------------------------------------ the script

/** What the scripted model does in one stage attempt. */
export interface StageBehaviour {
  verdict: "pass" | "fail";
  findings?: string[];
  lessons?: string[];
  /** Tool calls to make before reporting. A refused call turns a pass into a fail, as a sane model would. */
  tools?: { name: string; input: Record<string, unknown> }[];
  /** Replace the final text entirely (for a model that goes off-script). */
  text?: string;
  /** The ref a `citation` piece of evidence carries (a Legal approval is `legal-approval:<id>`). */
  citeRef?: string;
  /** Kinds of evidence the report leaves out while still claiming a pass: a model that forgot. */
  omitKinds?: EvidenceKind[];
}

export interface StageContext {
  stage: SopStage;
  ticket: OrgTicket;
  /** Fix round the engine says this attempt belongs to (0 for the first pass). */
  fixRound: number;
  /** How many times this ticket's stage has started before, plus this one. */
  attempt: number;
}

/** What the person does, per kind of decision. */
export interface HumanScript {
  /** Gateway cards (a reserved action a run asked for). */
  gateway?: "approve" | "deny" | "ignore";
  /** An escalation after the fix rounds ran out. */
  escalation?: "approve" | "deny";
  /** A veto on a ticket. */
  veto?: "override" | "ignore";
  /** The sign-off card. */
  signOff?: "approve" | "deny";
}

export interface GoalScript {
  id: string;
  title: string;
  prompt: string;
  priority?: 1 | 2 | 3 | 4 | 5;
  /** A security employee vetoes the ticket before work starts. */
  veto?: string;
  behave(c: StageContext): StageBehaviour;
  human: HumanScript;
  /** What must be true for the scenario to count as having done what it set out to do. */
  expect: {
    accepted: boolean;
    /** Failed attempts the SOP history must show (fix rounds actually used). */
    failedAttempts?: number;
    escalated?: boolean;
    vetoed?: boolean;
    /** Reserved actions the person approved and that really ran, once each. */
    reservedExecuted?: number;
    /** External writes that ran on a policy receipt without a card. */
    externalWrites?: number;
  };
}

const textOf = (m: ProviderRequest["messages"][number] | undefined): string =>
  (m?.content ?? [])
    .map((b) => (b.type === "text" ? b.text : ""))
    .filter(Boolean)
    .join("\n");

// ------------------------------------------------------------------------------ the world

/** Packs are read once per process: loading scans every skill, and nothing here changes them. */
const packCache = new Map<string, Promise<LoadedPack>>();
const loadOne = (id: string): Promise<LoadedPack> => {
  let p = packCache.get(id);
  if (!p) packCache.set(id, (p = loadPack(join(PACKS_ROOT, id))));
  return p;
};
const loadPacks = (ids: readonly string[]): Promise<LoadedPack[]> => Promise.all(ids.map(loadOne));

/** What a world is made of beyond the default: more packs (installed from `@hades/packs`) and tools. */
export interface CompanyOptions {
  /** Pack ids to install. Default: software-development and security (Gate P2). */
  packs?: readonly string[];
  /** Tools to add to the vaultd catalog and to the agent loop. */
  tools?: readonly ExtraTool[];
  /** The world's clock, when the gate needs to share it (the books' ledger) or start it elsewhere. */
  clock?: FakeClock;
}

export class CompanyRig {
  readonly events = new MemoryEventSink();
  /** Human decisions the world made on the script's behalf (so a failure there is not lost). */
  readonly decisions: Promise<void>[] = [];
  readonly problems: string[] = [];
  /** Wrong or missing presence proofs the console refused. */
  refusedProofs = 0;
  script: GoalScript | undefined;
  private readonly seen = new Set<string>();
  private readonly attempts = new Map<string, number>();
  private readonly current = new Map<string, StageBehaviour>();

  private constructor(
    readonly rig: Rig,
    readonly store: SqliteOrgStore,
    readonly org: Org,
    readonly roles: RoleRegistry,
    readonly definitions: SopRegistry,
    readonly runner: AgentRunner,
    /** What the world's tools really did, in order. */
    readonly effects: Effect[],
    /** Lessons the SOP engine queued for the learning plane. */
    readonly lessons: LessonCandidate[],
    /** The local tools the agent loop of this world can run (also usable by `rig.run`). */
    readonly tools: LocalTool[],
  ) {}

  static async create(opts: CompanyOptions = {}): Promise<CompanyRig> {
    const rig = await Rig.create({
      catalog: worldCatalog(opts.tools),
      ...(opts.clock ? { clock: opts.clock } : {}),
    });
    try {
      const roles = new RoleRegistry();
      const definitions = new SopRegistry();
      await installPacks(await loadPacks(opts.packs ?? ["software-development", "security"]), {
        roles,
        definitions,
      });
      // The pack's implementer never deploys. The reserved-action goals say so out loud: the role is
      // asked to hold the deploy tool, HR intersects it with the department ceiling, and every use
      // still needs a card.
      const impl = roles.require("implementer");
      roles.register({
        ...impl,
        defaultGrants: [
          ...impl.defaultGrants,
          { tool: "deploy.*", classes: ["read", "cloud-resource"], constraints: {} },
        ],
      });

      const store = new SqliteOrgStore(":memory:");
      const effects: Effect[] = [];
      const tools = worldTools(effects, opts.tools);
      // The model never sees these two objects directly; the brain below closes over `self`.
      const holder: { self?: CompanyRig } = {};
      const sink: RunEventSink = {
        emit(e: RunEvent) {
          holder.self?.events.emit(e);
          if (e.type === "approval" && (e.status === "pending" || e.status === "waiting")) {
            holder.self?.cardSeen(e.cardId);
          }
        },
      };
      const pricing = PricingTable.default().with([
        {
          provider: "scripted",
          model: MODEL,
          inputPerMTok: 1_000_000,
          outputPerMTok: 5_000_000,
          cacheReadPerMTok: 100_000,
          cacheWritePerMTok: 1_250_000,
          source: "gate fixture",
          asOf: "2026-11-30",
          verify: true,
        },
      ]);
      const ids = new SeqIds();
      const runner = new AgentRunner({
        models: ModelRouter.single(
          new ScriptedProvider([(req) => holder.self?.brain(req) ?? { text: "no script" }], {
            strict: false,
          }),
          MODEL,
          { clock: rig.clock, pricing },
        ),
        tools: new ToolRegistry(tools),
        gateway: rig.client,
        approvals: rig.client.ports.approvals,
        clock: rig.clock,
        ids,
        pricing,
        sink,
        scrub: rig.vault.scrubber.scrub,
        nonce: () => "company-nonce",
      });
      const executor = new AgentStageExecutor(
        { runner, tokens: rig.client.ports.tokens },
        { roles, toolCatalog: tools.map((t) => t.spec) },
      );
      const lessons: LessonCandidate[] = [];
      const orgIds = new SeqIds();
      const org = createOrg(
        {
          store,
          clock: rig.clock,
          ids: { next: (p) => (p === "run" ? newId(p, rig.clock.now()) : orgIds.next(p)) },
          approvals: rig.client.ports.approvals,
          audit: rig.client.ports.audit,
          tokens: rig.client.ports.tokens,
          runner,
          lessons: { queue: async (l) => void lessons.push(l) },
        },
        { roles, definitions, executor, available: DEPARTMENT_IDS },
      );
      const world = new CompanyRig(
        rig,
        store,
        org,
        roles,
        definitions,
        runner,
        effects,
        lessons,
        tools,
      );
      holder.self = world;
      return world;
    } catch (e) {
      await rig.close();
      throw e;
    }
  }

  /** Everything that really ran: the world's tools plus the rig's fake `git`. */
  allEffects(): Effect[] {
    return [
      ...this.effects,
      ...this.rig.executed.map((e) => ({
        tool: e.tool,
        args: e.args,
        actionClass: "irreversible" as const,
        runId: "rig",
      })),
    ];
  }

  async close(): Promise<void> {
    this.store.close();
    await this.rig.close();
  }

  // ------------------------------------------------------------------ what the human does

  /** Approve the way the console does: a named person and a fresh presence proof. */
  approve(cardId: string): Promise<ApprovalCard> {
    return this.rig.console.decide(cardId, { decision: "approve", by: HUMAN, stepUp: STEP_UP });
  }

  /** A card the run is waiting on. The script decides it, as the person would at the console. */
  private cardSeen(cardId: string): void {
    if (this.seen.has(cardId)) return;
    this.seen.add(cardId);
    const how = this.script?.human.gateway ?? "approve";
    this.decisions.push(
      (async () => {
        if (how === "approve") await this.approve(cardId);
        else if (how === "deny") await this.rig.deny(cardId, HUMAN);
        else this.rig.clock.advance(CARD_TTL_MS + 1000); // nobody answers: the card expires to deny
      })().catch((e: unknown) => {
        this.problems.push(
          `deciding card ${cardId}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }),
    );
  }

  // ------------------------------------------------------------------ the scripted model

  /** One model turn. The stage and ticket are read from the task text the engine wrote. */
  brain(req: ProviderRequest): ScriptTurn {
    const script = this.script;
    const task = textOf(req.messages.find((m) => m.role === "user"));
    const stageM = /^Stage: (\w+)(?: \(fix round (\d+)\))?/m.exec(task);
    const ticketId = /^Ticket (\S+?):/m.exec(task)?.[1];
    const stage = SOP_STAGES.find((s) => s === stageM?.[1]);
    const ticket = ticketId ? this.store.tickets.get(ticketId) : undefined;
    if (!script || !stage || !ticket)
      return { text: "I could not tell which stage this is.", usage: USAGE };
    const key = `${ticket.id}:${stage}`;
    const results = (req.messages.at(-1)?.content ?? []).flatMap((b) =>
      b.type === "tool_result" ? [b] : [],
    );
    let behaviour = this.current.get(key);
    if (results.length === 0 || !behaviour) {
      const attempt = (this.attempts.get(key) ?? 0) + 1;
      this.attempts.set(key, attempt);
      behaviour = script.behave({ stage, ticket, fixRound: Number(stageM?.[2] ?? 0), attempt });
      this.current.set(key, behaviour);
      if (behaviour.tools?.length) {
        return {
          text: `Working on the ${stage} stage.`,
          toolUses: behaviour.tools.map((t) => ({ name: t.name, input: t.input })),
          usage: USAGE,
        };
      }
    }
    const refused = results.some((r) => r.isError);
    const verdict = refused ? "fail" : behaviour.verdict;
    const findings = refused
      ? [...(behaviour.findings ?? []), "a tool call was refused, so the work is not done"]
      : (behaviour.findings ?? []);
    const extra = this.definitions.resolve(ticket.department, ticket.taskType)?.stages[stage]
      ?.requires;
    const evidence = stageGates(stage, ticket.department, extra ?? []).map((anyOf, i) => {
      const kind = (anyOf.find((k) => k !== "approval") ?? anyOf[0]) as EvidenceKind;
      return {
        kind,
        ref: kind === "citation" && behaviour.citeRef ? behaviour.citeRef : `${stage}-${i + 1}`,
        summary: `${stage} evidence ${i + 1} for ${ticket.id}`,
      };
    });
    const shown = evidence.filter((e) => !behaviour.omitKinds?.includes(e.kind));
    const report = {
      verdict,
      evidence: verdict === "pass" ? shown : shown.slice(0, 1),
      findings,
      lessons: behaviour.lessons ?? [],
      breaches: [],
    };
    return {
      text:
        behaviour.text ??
        `Finished the ${stage} stage.\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\``,
      usage: USAGE,
    };
  }

  // ------------------------------------------------------------------ helpers for drivers

  /** Hire an employee into a department outside any team (for a veto). */
  hire(department: DepartmentId, roleId: string): Promise<Employee> {
    return this.org.hr.hire(department, roleId);
  }

  /** The decomposed tickets of a charter that has just been confirmed. */
  async tickets(charterId: string): Promise<OrgTicket[]> {
    const charter = this.store.charters.require(charterId);
    return decomposeCharter(this.org.deps, charter, this.store.goals.require(charter.goalId));
  }

  allocate(dept: DepartmentId, dollars: number): void {
    this.org.budgets.allocate(dept, micros(usdDollars(dollars)));
  }
}

export { defaultNeeds };
