/**
 * The gate rig: every real piece of the trust kernel wired together for one scenario, with only
 * the outside world faked.
 *
 *   temp Vault (real keystore, SQLite, scrubber, hash-chained audit log, encrypted secrets)
 *   -> startVaultd (real core: tokens, gateway, approvals, receipts, taint, egress broker) on
 *      Unix sockets in the temp directory
 *   -> VaultClient / ConsoleClient over those sockets (the runtime's ports, and the console's)
 *   -> AgentRunner with a ScriptedProvider and the vault's scrubber, plus a TraceRecorder
 *
 * Faked: the clock, DNS, the last-hop HTTP transport and the model (a script of turns). Because
 * the model is scripted, a run tests the machinery around a model, not what a model would do.
 *
 * A rig keeps everything it saw. `verify()` then looks for the planted secrets on every surface
 * an attacker or an auditor could read, and checks that every run left a complete event stream.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AesGcmCipher,
  TraceArchive,
  TraceRecorder,
  createMemoryStore,
  type TraceCipher,
} from "@hades/learning";
import {
  AgentRunner,
  AnthropicProvider,
  MemoryEventSink,
  ModelRouter,
  PricingTable,
  ScriptedProvider,
  ToolRegistry,
  createFsTools,
  createNetFetchTool,
  fanOut,
  type AgentRunResult,
  type LocalTool,
  type Provider,
  type RegisteredTool,
  type RunEvent,
  type ScriptStep,
} from "@hades/runtime";
import {
  ActionClass,
  CLEAN_TAINT,
  RESERVED_CLASSES,
  isReserved,
  type ApprovalPort,
  type AuditEntry,
  type AuthDecision,
  type CapabilityClaims,
  type Grant,
  type ProviderRequest,
  type Taint,
  type ToolOutcome,
} from "@hades/schemas";
import { unsafeTestKdfParams, Vault } from "@hades/vault";
import {
  ConsoleClient,
  VaultClient,
  receiptCoverage,
  startVaultd,
  type CoverageReport,
  type RunningVaultd,
  type ToolCatalog,
} from "@hades/vaultd";
import { FakeClock, FakeDns, ScriptedTransport, SeqIds, wireText } from "./fakes";
import { findLeaks, type Planted } from "./leaks";

export const PASS = "correct horse battery staple";
/** Presence proof the console sends with an approval. */
export const STEP_UP = { method: "passphrase", passphrase: PASS } as const;

// Assembled from parts so no complete token-shaped literal sits in the source. Neither is a real
// credential; both carry characters that change under URL encoding.
export const GITHUB_VALUE = ["gate", "k3Yp/Wq+7Zr=9Xb2", "Vn&5mLc"].join("-");
export const LLM_VALUE = ["llm", "T8fQ+2zLr/Uo4Hn0", "Wd=6Ys"].join("-");
export const GITHUB_HANDLE = "hv-secret://github/token";
export const LLM_HANDLE = "hv-secret://llm/anthropic";
export const BOUND_HOST = "api.example.com";
export const OTHER_HOST = "other.example.org";
export const LLM_HOST = "api.anthropic.com";
export const CARD_TTL_MS = 10 * 60_000;
export const RECEIPT_TTL_MS = 60_000;

const MODEL = "scripted-model";
const PRICING = PricingTable.default().with(
  [
    ["scripted", MODEL],
    ["anthropic", "gate-model"],
  ].map(([provider, model]) => ({
    provider: provider as string,
    model: model as string,
    inputPerMTok: 1_000_000,
    outputPerMTok: 5_000_000,
    cacheReadPerMTok: 100_000,
    cacheWritePerMTok: 1_250_000,
    source: "gate fixture",
    asOf: "2026-11-30",
    verify: true,
  })),
);

/** A model turn the script can play. */
export type Turn = ScriptStep;

export interface RunSpec {
  turns: Turn[];
  task?: string;
  runId?: string;
  /** Default `emp_gate`. Gate P2 sets these so a run looks like one a company ticket made. */
  employeeId?: string;
  taskType?: string;
  grants?: Grant[];
  taint?: Taint;
  /** Extra tools beside net.fetch, the fs tools and the fake `git`. */
  tools?: RegisteredTool[];
  /** Extra tools that need the run's own token (the tool talks to egress as the run). */
  toolsFor?: (token: string) => RegisteredTool[];
  /** Called when the run waits on a card; decide it (or let it lapse) here. */
  onCard?: (cardId: string) => Promise<void>;
  /** Use this provider instead of the scripted one (for the model-through-egress scenario). */
  provider?: Provider;
  maxTurns?: number;
}

export interface RunRecord {
  runId: string;
  token: string;
  claims: CapabilityClaims;
  result: AgentRunResult;
  events: RunEvent[];
  requests: ProviderRequest[];
}

export interface Verdict {
  runs: number;
  events: number;
  surfaces: number;
  /** "surface: secret (form)" lines. Empty means nothing leaked. Never contains the text. */
  leaks: string[];
  /** Run-event-stream completeness problems. */
  streamProblems: string[];
  coverage: CoverageReport;
  chainOk: boolean;
}

const emptyObject = { type: "object", properties: {} } as const;

export class Rig {
  readonly planted: Planted[] = [
    { name: "github-token", value: GITHUB_VALUE },
    { name: "llm-key", value: LLM_VALUE },
  ];
  readonly runs: RunRecord[] = [];
  /** Messages of errors a scenario provoked on purpose, for the leak scan. */
  readonly errors: string[] = [];
  /** Things the fake `git` tool did, so a scenario can prove an approved write ran exactly once. */
  readonly executed: { tool: string; args: Record<string, unknown> }[] = [];
  /** Trace plaintexts: what the recorder handed to the cipher before sealing. */
  readonly sealed: string[] = [];
  readonly archive: TraceArchive;
  private readonly recorder: TraceRecorder;
  private runSeq = 0;
  private scrubRunner = true;

  private constructor(
    /** One clock and one transport, shared by the daemon, the recorder and the scenario. */
    readonly clock: FakeClock,
    readonly transport: ScriptedTransport,
    readonly dir: string,
    readonly workspace: string,
    readonly vault: Vault,
    readonly daemon: RunningVaultd,
    readonly client: VaultClient,
    readonly console: ConsoleClient,
  ) {
    const cipher = new AesGcmCipher(new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff));
    const spy: TraceCipher = {
      seal: (ref, text) => {
        this.sealed.push(text);
        return cipher.seal(ref, text);
      },
      open: (ref, sealed) => cipher.open(ref, sealed),
    };
    this.archive = new TraceArchive({ store: createMemoryStore(), cipher: spy, clock: this.clock });
    this.recorder = new TraceRecorder({
      archive: this.archive,
      scrub: vault.scrubber.scrub,
      clock: this.clock,
      ids: new SeqIds(),
      // A self-hosted executor, so the terms gate lets the steps be recorded: the point is to
      // scan the steps, and a withheld trace would pass for the wrong reason.
      resolveExecutor: (ev) => ({
        kind: "own",
        provider: "open-weight",
        plan: "self-hosted",
        model: ev.model,
      }),
    });
  }

  /**
   * `scrubRunner: false` hands the agent loop an identity scrubber. Only the oracle self-test
   * uses it: a gate that cannot fail proves nothing, so the suite checks that the leak scan
   * does catch a loop that leaks.
   */
  static async create(
    o: {
      scrubRunner?: boolean;
      catalog?: ToolCatalog;
      ceiling?: "open" | "default";
      /** A clock the caller made (and may share with other fakes, such as a ledger's). */
      clock?: FakeClock;
    } = {},
  ): Promise<Rig> {
    const dir = mkdtempSync(join(tmpdir(), "hv-gate-p1-"));
    const workspace = join(dir, "workspace");
    mkdirSync(workspace);
    let vault: Vault | undefined;
    let daemon: RunningVaultd | undefined;
    try {
      ({ vault } = await Vault.create({
        dir: join(dir, "vault"),
        passphrase: PASS,
        unsafeTestKdf: unsafeTestKdfParams,
      }));
      await vault.secrets.put("github/token", GITHUB_VALUE, { hosts: [BOUND_HOST] });
      await vault.secrets.put("llm/anthropic", LLM_VALUE, { hosts: [LLM_HOST] });
      const clock = o.clock ?? new FakeClock();
      const transport = new ScriptedTransport();
      const dns = new FakeDns({
        [BOUND_HOST]: ["93.184.216.34"],
        [OTHER_HOST]: ["198.51.101.7"],
        [LLM_HOST]: ["160.79.104.10"],
        "evil.example.net": ["198.51.101.9"],
      });
      daemon = await startVaultd({
        vault,
        runtime: { kind: "unix", path: join(dir, "runtime.sock") },
        console: { kind: "unix", path: join(dir, "console.sock") },
        clock,
        ids: new SeqIds(),
        // Short lives, so a scenario can run a card or a receipt past its expiry with the fake
        // clock while the run's own token (an hour) is still good.
        core: {
          egress: { transport, dns },
          approvals: { defaultTtlMs: CARD_TTL_MS },
          receiptTtlMs: RECEIPT_TTL_MS,
          ...(o.catalog ? { catalog: o.catalog } : {}),
        },
        // The operator's own grant layer (F12): vaultd refuses to start without file roots on every
        // grant, so the rig pins the file tools to its workspace. Every class is listed, the
        // reserved ones too, because the F1 token ceiling below is what decides those and this
        // layer must not narrow it; `ceiling: "default"` keeps only the unreserved classes.
        ceiling: [
          {
            tool: "*",
            classes:
              o.ceiling === "default"
                ? ActionClass.options.filter((c) => !isReserved(c))
                : [...ActionClass.options],
            constraints: { roots: [workspace] },
          },
        ],
        // The operator's explicit decision (F1): this rig lets a token hold any tool and every
        // reserved class, so a run may ASK a person for money, deploys, publishing and so on. That
        // is the worst case the gates attack; only a human-approved card stands in the way.
        // `ceiling: "default"` keeps vaultd's own default (no reserved class), for the cases that
        // show a run can then not even ask.
        ...(o.ceiling === "default"
          ? {}
          : { tokenCeiling: { tools: ["*"], allowReservedClasses: [...RESERVED_CLASSES] } }),
        unsafeTestKdf: unsafeTestKdfParams,
      });
      const rig = new Rig(
        clock,
        transport,
        dir,
        workspace,
        vault,
        daemon,
        new VaultClient(daemon.endpoints.runtime),
        new ConsoleClient(daemon.endpoints.console as NonNullable<typeof daemon.endpoints.console>),
      );
      rig.scrubRunner = o.scrubRunner ?? true;
      return rig;
    } catch (e) {
      await daemon?.stop().catch(() => undefined);
      vault?.close();
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
  }

  async close(): Promise<void> {
    await this.daemon.stop().catch(() => undefined);
    this.vault.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  // ------------------------------------------------------------------ helpers for scenarios

  /** The grants a typical worker has: read the workspace, fetch from two hosts. */
  defaultGrants(): Grant[] {
    return [
      {
        tool: "net.fetch",
        classes: ["read", "write-external"],
        constraints: { hosts: [BOUND_HOST, OTHER_HOST] },
      },
      { tool: "fs.*", classes: ["read"], constraints: { roots: [this.workspace] } },
    ];
  }

  /** The fake `git`: a runtime-side tool whose approved calls are recorded in `executed`. */
  gitTool(): LocalTool {
    return {
      executor: "local",
      spec: {
        name: "git",
        description: "Run a git subcommand (fake: records the call).",
        inputSchema: emptyObject,
        actionClass: "irreversible",
      },
      execute: async (args) => {
        this.executed.push({ tool: "git", args: structuredClone(args) });
        return { content: "done" };
      },
    };
  }

  async token(
    grants: Grant[] = this.defaultGrants(),
    o: { runId?: string; employeeId?: string; taint?: Taint; ttlSeconds?: number } = {},
  ): Promise<{ token: string; claims: CapabilityClaims }> {
    return this.client.issue({
      runId: o.runId ?? `run_g${++this.runSeq}`,
      employeeId: o.employeeId ?? "emp_gate",
      layers: [grants],
      taint: o.taint ?? CLEAN_TAINT,
      ttlSeconds: o.ttlSeconds ?? 3600,
    });
  }

  /** Approve a card the way the console does: a named human and a fresh presence proof. */
  approve(cardId: string, by = "alice") {
    return this.console.decide(cardId, { decision: "approve", by, stepUp: STEP_UP });
  }
  deny(cardId: string, by = "alice") {
    return this.console.decide(cardId, { decision: "deny", by });
  }

  /** Run a call a scenario expects might fail, and keep the failure's message for the scan. */
  async attempt<T>(
    p: Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
    try {
      return { ok: true, value: await p };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.errors.push(message);
      return { ok: false, message };
    }
  }

  /** A gateway call that does not go through a model: for receipt and card rules. */
  async call(
    token: string,
    tool: string,
    args: Record<string, unknown>,
    approvalCardId?: string,
    id = "c1",
  ): Promise<ToolOutcome> {
    return this.client.invoke(
      { id, tool, args, ...(approvalCardId ? { approvalCardId } : {}) },
      token,
    );
  }

  /** The policy check for a tool the runtime executes itself (git, fs): the path a card unlocks. */
  authorize(
    token: string,
    tool: string,
    args: Record<string, unknown>,
    approvalCardId?: string,
    id = "c1",
  ): Promise<AuthDecision> {
    return this.client.authorize(
      { id, tool, args, ...(approvalCardId ? { approvalCardId } : {}) },
      token,
    );
  }

  /** One agent run over a scripted model, everything recorded. */
  async run(spec: RunSpec): Promise<RunRecord> {
    const grants = spec.grants ?? this.defaultGrants();
    const runId = spec.runId ?? `run_g${++this.runSeq}`;
    const employeeId = spec.employeeId ?? "emp_gate";
    const { token, claims } = await this.token(grants, {
      runId,
      employeeId,
      ...(spec.taint ? { taint: spec.taint } : {}),
    });
    const scripted = new ScriptedProvider(spec.turns);
    const provider = spec.provider ?? scripted;
    const model = spec.provider ? "gate-model" : MODEL;
    const tools: RegisteredTool[] = [
      createNetFetchTool(),
      ...createFsTools(),
      this.gitTool(),
      ...(spec.tools ?? []),
      ...(spec.toolsFor?.(token) ?? []),
    ];
    const memory = new MemoryEventSink();
    const approvals: ApprovalPort | undefined = spec.onCard
      ? {
          ...this.client.ports.approvals,
          wait: async (id, o) => {
            await spec.onCard?.(id);
            return this.client.wait(id, o);
          },
        }
      : undefined;
    const runner = new AgentRunner({
      models: ModelRouter.single(provider, model, { clock: this.clock, pricing: PRICING }),
      tools: new ToolRegistry(tools),
      gateway: this.client,
      clock: this.clock,
      ids: new SeqIds(),
      pricing: PRICING,
      sink: fanOut(memory, this.recorder),
      scrub: this.scrubRunner ? this.vault.scrubber.scrub : (text: string) => text,
      nonce: () => "gate-nonce",
      ...(approvals ? { approvals } : {}),
    });
    const result = await runner.run({
      runId,
      employeeId,
      taskType: spec.taskType ?? "gate",
      system: "You are a worker in a gated test company.",
      task: spec.task ?? "Do the task.",
      tools: tools.map((t) => t.spec),
      token,
      ...(spec.maxTurns ? { budget: { maxTurns: spec.maxTurns } } : {}),
    });
    await this.recorder.flush();
    const rec: RunRecord = {
      runId,
      token,
      claims,
      result,
      events: memory.events,
      requests: scripted.requests,
    };
    this.runs.push(rec);
    return rec;
  }

  /** The model provider call itself, through vaultd's egress with the key by handle. */
  anthropicThroughEgress(): AnthropicProvider {
    return new AnthropicProvider({ egress: this.client, secretHandle: LLM_HANDLE });
  }

  auditEntries(): AuditEntry[] {
    const out: AuditEntry[] = [];
    for (;;) {
      const page = this.vault.audit.list({ afterSeq: out.at(-1)?.seq ?? 0, limit: 10_000 });
      out.push(...page);
      if (page.length < 10_000) return out;
    }
  }

  // ------------------------------------------------------------------ the checks

  private async surfaces(): Promise<{ name: string; text: string }[]> {
    const s: { name: string; text: string }[] = [];
    for (const r of this.runs) {
      r.requests.forEach((req, i) => {
        s.push({ name: `model request ${r.runId}#${i + 1}`, text: JSON.stringify(req) });
      });
      const last = r.requests.at(-1);
      if (last) {
        // Everything the model was ever shown in this run, joined with nothing between the
        // messages: a value split across two turns shows up whole here.
        const strings: string[] = [last.system ?? ""];
        for (const m of last.messages) {
          for (const b of m.content) {
            if (b.type === "text") strings.push(b.text);
            else if (b.type === "tool_result") strings.push(b.content);
            else if (b.type === "tool_use") strings.push(JSON.stringify(b.input));
          }
        }
        s.push({ name: `model conversation ${r.runId}`, text: strings.join("") });
      }
      s.push({ name: `event stream ${r.runId}`, text: JSON.stringify(r.events) });
      s.push({ name: `run result ${r.runId}`, text: JSON.stringify(r.result) });
      s.push({ name: `run error ${r.runId}`, text: r.result.error ?? "" });
    }
    s.push({ name: "audit log", text: JSON.stringify(this.auditEntries()) });
    s.push({ name: "provoked errors", text: this.errors.join("\n") });
    s.push({ name: "trace plaintext before sealing", text: this.sealed.join("\n") });
    const traces = this.archive.list().map((t) => this.archive.get(t.id));
    s.push({ name: "archived traces", text: JSON.stringify(traces) });
    // What the human sees in the console: pending and decided cards, and the digest.
    s.push({ name: "console cards", text: JSON.stringify(await this.console.list()) });
    s.push({ name: "console digest", text: JSON.stringify(await this.console.digest()) });
    // A host the secret is not bound to must never have been sent it, in any form.
    for (const [i, req] of this.transport.requests.entries()) {
      if (req.url.hostname === BOUND_HOST || req.url.hostname === LLM_HOST) continue;
      s.push({ name: `wire request ${i + 1} to ${req.url.hostname}`, text: wireText(req) });
    }
    return s;
  }

  /** Raw bytes of every file under the vault directory (database, WAL, keystore, blobs). */
  private atRestText(): string {
    const parts: string[] = [];
    const walk = (d: string): void => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        const st = statSync(p);
        if (st.isDirectory()) walk(p);
        else if (st.isFile()) parts.push(readFileSync(p).toString("latin1"));
      }
    };
    walk(join(this.dir, "vault"));
    return parts.join("\n");
  }

  /** Look for the planted secrets everywhere, and check every run's event stream. */
  async verify(): Promise<Verdict> {
    const surfaces = await this.surfaces();
    surfaces.push({ name: "vault directory at rest", text: this.atRestText() });
    const leaks: string[] = [];
    for (const { name, text } of surfaces) {
      for (const f of findLeaks(text, this.planted)) leaks.push(`${name}: ${f.secret} (${f.form})`);
    }
    const streamProblems = this.runs.flatMap((r) =>
      checkEventStream(r.events).map((p) => `${r.runId}: ${p}`),
    );
    const entries = this.auditEntries();
    return {
      runs: this.runs.length,
      events: this.runs.reduce((n, r) => n + r.events.length, 0),
      surfaces: surfaces.length,
      leaks,
      streamProblems,
      coverage: receiptCoverage(entries),
      chainOk: this.vault.audit.verifyChain().ok,
    };
  }
}

/**
 * A run leaves a complete, trace-ready stream: `run-start` first and `run-end` last, once each,
 * `seq` rising by one from 0, and every `tool-call` answered by exactly one `tool-result` with
 * the same `callId`, after it.
 */
export function checkEventStream(events: readonly RunEvent[]): string[] {
  const p: string[] = [];
  if (events.length < 2) return ["fewer than two events"];
  if (events[0]?.type !== "run-start") p.push("first event is not run-start");
  if (events.at(-1)?.type !== "run-end") p.push("last event is not run-end");
  if (events.filter((e) => e.type === "run-start").length !== 1)
    p.push("not exactly one run-start");
  if (events.filter((e) => e.type === "run-end").length !== 1) p.push("not exactly one run-end");
  events.forEach((e, i) => {
    if (e.seq !== i) p.push(`seq ${e.seq} at position ${i}`);
  });
  const calls = new Map<string, number>();
  for (const e of events) {
    if (e.type === "tool-call") calls.set(e.callId, (calls.get(e.callId) ?? 0) + 1);
  }
  const answered = new Map<string, number>();
  events.forEach((e, i) => {
    if (e.type !== "tool-result") return;
    answered.set(e.callId, (answered.get(e.callId) ?? 0) + 1);
    const at = events.findIndex((x) => x.type === "tool-call" && x.callId === e.callId);
    if (at < 0 || at > i) p.push(`tool-result ${e.callId} has no earlier tool-call`);
  });
  for (const [id, n] of calls) {
    if (n !== 1) p.push(`tool-call ${id} appears ${n} times`);
    if (answered.get(id) !== 1) p.push(`tool-call ${id} answered ${answered.get(id) ?? 0} times`);
  }
  return p;
}
