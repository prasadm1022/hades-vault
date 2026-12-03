/**
 * The tool gateway: the policy decision point for every tool call.
 *
 * Pipeline (every step fails closed, every outcome is audited with its reason):
 *
 *   token -> shape -> executor/mode -> args schema -> class (vaultd's catalog, never the runtime)
 *   -> grant for (tool, class) -> taint vs reserved class -> call caps (peek)
 *   -> reserved: approved card bound to the exact args, redeemed into a receipt and consumed
 *      write-external: vaultd mints and consumes a policy receipt itself
 *   -> call caps (commit) -> audit allow -> (invoke only) execute
 *
 * Receipts are minted, checked and consumed in here; callers only ever name an approved card.
 * Decisions are serialised so a card or receipt cannot be spent twice by racing calls.
 */
import {
  hashArgs,
  isReserved,
  ToolCall,
  type ActionClass,
  type AuditPort,
  type AuthDecision,
  type CapabilityClaims,
  type ClockPort,
  type EgressPort,
  type EgressRequest,
  type EgressResponse,
  type GatewayPort,
  type Grant,
  type Taint,
  type ToolOutcome,
} from "@hades/schemas";
import { z } from "zod";
import type { ApprovalService } from "./approvals";
import type { ToolCatalog } from "./catalog";
import { callLimits, type EgressBroker } from "./egress/broker";
import type { RunCounters } from "./counters";
import { ApprovalError, ReceiptError, VaultdError } from "./errors";
import { resolveGrant, toolMatches } from "./grants";
import type { ReceiptBook } from "./receipts";
import { Mutex } from "./store";
import { scopeOf, type TaintTracker } from "./taint";
import type { TokenVerifier } from "./tokens";

export interface ExecutorContext {
  call: ToolCall;
  /** The arguments after the executor's schema (defaults applied). */
  args: Record<string, unknown>;
  claims: CapabilityClaims;
  constraints: Grant["constraints"];
  actionClass: ActionClass;
  receiptId?: string;
}

export interface Executor {
  /** Validates the arguments before any policy step spends a receipt. */
  schema?: z.ZodType<Record<string, unknown>>;
  run(ctx: ExecutorContext): Promise<{ content: string; taint?: Taint }>;
}

export interface GatewayOptions {
  tokens: TokenVerifier;
  catalog: ToolCatalog;
  approvals: ApprovalService;
  receipts: ReceiptBook;
  taint: TaintTracker;
  counters: RunCounters;
  audit: AuditPort;
  clock: ClockPort;
  egress?: EgressBroker;
  /** Scrubs strings that come back from executors or runtime reports before they are stored. */
  redact?: (s: string) => string;
  /** Pending approval cards one run may hold at once. Default 10. */
  maxPendingCardsPerRun?: number;
}

type Decision =
  | {
      kind: "allow";
      claims: CapabilityClaims;
      actionClass: ActionClass;
      constraints: Grant["constraints"];
      args: Record<string, unknown>;
      receiptId?: string;
    }
  | { kind: "deny"; reason: string }
  | { kind: "approval"; cardId: string; reason: string };

const ReportResult = z.object({
  ok: z.boolean(),
  summary: z.string(),
  taint: z.object({ tainted: z.boolean(), sources: z.array(z.string()).default([]) }).optional(),
});

const NetFetchArgs = z.object({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]),
  url: z.string().max(8192),
  headers: z.record(z.string(), z.string()).default({}),
  body: z.string().optional(),
  auth: z
    .object({
      handle: z.string(),
      scheme: z.enum(["bearer", "header", "basic"]),
      header: z.string().optional(),
    })
    .optional(),
  timeoutMs: z.number().int().positive().max(300_000).default(60_000),
});

const cap = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}...` : s);

export class Gateway implements GatewayPort {
  private readonly executors = new Map<string, Executor>();
  private readonly lock = new Mutex();
  private readonly maxPending: number;

  constructor(private readonly o: GatewayOptions) {
    this.maxPending = o.maxPendingCardsPerRun ?? 10;
    if (o.egress) {
      const egress = o.egress;
      this.registerExecutor("net.fetch", {
        schema: NetFetchArgs as unknown as z.ZodType<Record<string, unknown>>,
        run: async (ctx) => {
          const res = await egress.execute(ctx.args, {
            claims: ctx.claims,
            constraints: ctx.constraints,
            ...(ctx.receiptId ? { receiptId: ctx.receiptId } : {}),
          });
          return {
            content: JSON.stringify({ status: res.status, headers: res.headers, body: res.body }),
            taint: res.taint,
          };
        },
      });
    }
  }

  /** Register a vault-side tool. Its class still comes from the catalog, not from here. */
  registerExecutor(tool: string, executor: Executor): void {
    if (this.executors.has(tool))
      throw new TypeError(`gateway: executor already registered for ${tool}`);
    this.executors.set(tool, executor);
  }

  /** An EgressPort for the runtime that applies the full gateway policy (receipts for writes). */
  egressPort(): EgressPort {
    return {
      fetch: async (req: EgressRequest, token: string): Promise<EgressResponse> => {
        const out = await this.invoke(
          { id: "egress", tool: "net.fetch", args: req as unknown as Record<string, unknown> },
          token,
        );
        if (out.status === "needs-approval")
          throw new VaultdError("egress", `needs approval: ${out.cardId}`);
        if (out.status !== "ok")
          throw new VaultdError("egress", out.status === "error" ? out.message : out.reason);
        const parsed = JSON.parse(out.content) as Omit<EgressResponse, "taint">;
        return { ...parsed, taint: out.taint ?? { tainted: true, sources: ["web:unknown"] } };
      },
    };
  }

  // ------------------------------------------------------------ public ports

  async invoke(call: ToolCall, token: string): Promise<ToolOutcome> {
    const d = await this.decide(call, token, "invoke");
    if (d.kind === "deny") return { status: "denied", reason: d.reason };
    if (d.kind === "approval")
      return { status: "needs-approval", cardId: d.cardId, reason: d.reason };
    const exec = this.executors.get(call.tool) as Executor;
    const argsHash = hashArgs(call.tool, call.args);
    let outcome: ToolOutcome;
    try {
      const r = await exec.run({
        call,
        args: d.args,
        claims: d.claims,
        constraints: d.constraints,
        actionClass: d.actionClass,
        ...(d.receiptId ? { receiptId: d.receiptId } : {}),
      });
      const untrusted = this.o.catalog.isUntrustedOutput(call.tool);
      let taint = r.taint;
      if (untrusted) {
        const t: Taint = { tainted: true, sources: [this.o.catalog.taintSource(call)] };
        taint = taint
          ? { tainted: true, sources: [...new Set([...taint.sources, ...t.sources])] }
          : t;
      }
      if (taint?.tainted) await this.o.taint.observe(scopeOf(d.claims), taint);
      const content = this.o.redact ? this.o.redact(r.content) : r.content;
      outcome = { status: "ok", content, ...(taint ? { taint } : {}) };
    } catch (e) {
      // Only vaultd's own fixed messages leave; anything else may carry request details.
      const message = e instanceof VaultdError ? e.message : "tool failed";
      outcome = { status: "error", message: this.o.redact ? this.o.redact(message) : message };
    }
    await this.o.audit.append({
      actor: "gateway",
      action: "gateway.executed",
      subject: d.claims.sub,
      data: {
        tool: call.tool,
        class: d.actionClass,
        argsHash,
        ok: outcome.status === "ok",
        ...(d.receiptId ? { receiptId: d.receiptId } : {}),
      },
    });
    return outcome;
  }

  async authorize(call: ToolCall, token: string): Promise<AuthDecision> {
    const d = await this.decide(call, token, "authorize");
    if (d.kind === "deny") return { status: "deny", reason: d.reason };
    if (d.kind === "approval")
      return { status: "needs-approval", cardId: d.cardId, reason: d.reason };
    return {
      status: "allow",
      constraints: d.constraints,
      ...(d.receiptId ? { receiptId: d.receiptId } : {}),
    };
  }

  async report(
    call: ToolCall,
    token: string,
    result: { ok: boolean; summary: string; taint?: Taint },
  ): Promise<void> {
    let claims: CapabilityClaims;
    try {
      claims = await this.o.tokens.verify(token);
    } catch (e) {
      await this.o.audit.append({
        actor: "gateway",
        action: "gateway.report-refused",
        data: {
          tool: String(call?.tool).slice(0, 128),
          reason: e instanceof VaultdError ? e.message : "token refused",
        },
      });
      return;
    }
    const c = ToolCall.safeParse(call);
    const r = ReportResult.safeParse(result);
    if (!c.success || !r.success) {
      await this.o.audit.append({
        actor: "gateway",
        action: "gateway.report-refused",
        subject: claims.sub,
        data: { reason: "malformed report" },
      });
      // A malformed report cannot be trusted to say the output was clean.
      await this.o.taint.observe(scopeOf(claims), {
        tainted: true,
        sources: ["vaultd:malformed-report"],
      });
      return;
    }
    const tool = c.data.tool;
    if (r.data.taint?.tainted) await this.o.taint.observe(scopeOf(claims), r.data.taint);
    if (this.o.catalog.isUntrustedOutput(tool)) {
      await this.o.taint.observe(scopeOf(claims), {
        tainted: true,
        sources: [this.o.catalog.taintSource(c.data)],
      });
    }
    let argsHash: string | undefined;
    try {
      argsHash = hashArgs(tool, c.data.args);
    } catch {
      argsHash = undefined;
    }
    const summary = cap(this.o.redact ? this.o.redact(r.data.summary) : r.data.summary, 500);
    await this.o.audit.append({
      actor: "gateway",
      action: "gateway.report",
      subject: claims.sub,
      data: {
        tool,
        class: this.o.catalog.classify(c.data),
        ...(argsHash ? { argsHash } : {}),
        ok: r.data.ok,
        summary,
        ...(r.data.taint?.tainted ? { taintSources: r.data.taint.sources.slice(0, 16) } : {}),
      },
    });
  }

  // ------------------------------------------------------------ decision pipeline

  private async decide(
    rawCall: ToolCall,
    token: string,
    mode: "invoke" | "authorize",
  ): Promise<Decision> {
    return this.lock.run(async () => {
      const ctx: { tool?: string; cls?: ActionClass; argsHash?: string; runId?: string } = {};
      const deny = async (
        code: string,
        reason: string,
        extra: Record<string, unknown> = {},
      ): Promise<Decision> => {
        await this.o.audit.append({
          actor: "gateway",
          action: "gateway.deny",
          ...(ctx.runId ? { subject: ctx.runId } : {}),
          data: {
            mode,
            code,
            reason,
            tool: ctx.tool,
            class: ctx.cls,
            argsHash: ctx.argsHash,
            ...extra,
          },
        });
        return { kind: "deny", reason };
      };
      const needsApproval = async (cardId: string, reason: string): Promise<Decision> => {
        await this.o.audit.append({
          actor: "gateway",
          action: "gateway.needs-approval",
          ...(ctx.runId ? { subject: ctx.runId } : {}),
          data: {
            mode,
            code: "needs-approval",
            reason,
            tool: ctx.tool,
            class: ctx.cls,
            argsHash: ctx.argsHash,
            cardId,
          },
        });
        return { kind: "approval", cardId, reason };
      };

      // 1. token
      let claims: CapabilityClaims;
      try {
        claims = await this.o.tokens.verify(token);
      } catch (e) {
        const reason = e instanceof VaultdError ? e.message : "token could not be verified";
        return deny(e instanceof VaultdError && e.code === "killed" ? "killed" : "token", reason);
      }
      ctx.runId = claims.sub;

      // 2. shape
      const shaped = ToolCall.safeParse(rawCall);
      if (!shaped.success) return deny("invalid-call", "malformed tool call");
      const call = shaped.data;
      ctx.tool = call.tool.slice(0, 128);

      // 3. mode: vault-side tools are invoked, runtime-side tools are authorised
      const exec = this.executors.get(call.tool);
      if (mode === "invoke" && !exec) return deny("no-executor", "not a vault-side tool");
      if (mode === "authorize" && exec)
        return deny("vault-side", "vault-side tool: call invoke, not authorize");

      // 4. arguments
      let parsedArgs: Record<string, unknown> = call.args;
      if (exec?.schema) {
        const p = exec.schema.safeParse(call.args);
        if (!p.success) return deny("invalid-args", "arguments do not match the tool schema");
        parsedArgs = p.data;
      }
      let argsHash: string;
      try {
        argsHash = hashArgs(call.tool, call.args);
      } catch {
        return deny("invalid-args", "arguments cannot be hashed");
      }
      ctx.argsHash = argsHash;

      // 5. class: vaultd's table decides, never the runtime
      const cls = this.o.catalog.classify(call);
      ctx.cls = cls;

      // 6. grant, judged one grant at a time (F8): the call is allowed only if one single grant
      // allows the tool, the class and everywhere the call goes, under that grant's own cap.
      const any = resolveGrant(claims.grants, call.tool, cls);
      if (!any) {
        const toolGranted = claims.grants.some((g) => toolMatches(g.tool, call.tool));
        return deny(
          toolGranted ? "class-not-granted" : "tool-not-granted",
          toolGranted
            ? `action class ${cls} is not granted for ${ctx.tool}`
            : `tool ${ctx.tool} is not granted`,
        );
      }
      // 6b. where the call goes: a push's URL is bound into the call, a file call names a path,
      // a fetch names a host (F6, F8). A network push needs hosts to be named.
      const target = this.o.catalog.targetOf(call);
      if (target?.invalid) return deny("invalid-target", target.invalid);
      let eff = target ? resolveGrant(claims.grants, call.tool, cls, target) : any;
      // A vault-side tool (net.fetch) enforces its own hosts and says why it refused, with its own
      // audit entry: it runs under the first grant, never under a mix.
      if (!eff && this.executors.has(call.tool)) eff = any;
      if (!eff) {
        const hostWhy =
          target?.hosts !== undefined &&
          !any.candidates.some((g) =>
            resolveGrant([g], call.tool, cls, {
              hosts: target.hosts,
              ...(target.requireHosts ? { requireHosts: true } : {}),
            }),
          );
        if (hostWhy) {
          return any.candidates.every((g) => g.constraints.hosts === undefined)
            ? deny(
                "host-not-granted",
                `${ctx.tool} to a network host needs a grant that names its hosts`,
              )
            : deny("host-not-granted", `host ${target?.hosts?.[0]} is not granted for ${ctx.tool}`);
        }
        return deny("path-not-granted", `that path is outside the roots granted for ${ctx.tool}`);
      }

      // 7. taint
      const taint = await this.o.taint.current(claims);
      const reserved = isReserved(cls);
      if (reserved && taint.tainted) {
        return deny("tainted", `run is tainted: reserved class ${cls} is unavailable`, {
          taintSources: taint.sources.slice(0, 8),
        });
      }

      // 8. caps (peek first so a refused call spends nothing). The call runs under the first
      // candidate grant that has room under its own cap, with that grant's constraints alone.
      const total =
        claims.budget.maxToolCalls !== undefined
          ? [{ name: "#total", max: claims.budget.maxToolCalls }]
          : [];
      let chosen: (typeof eff.candidates)[number] | undefined;
      let blockedBy: string | undefined;
      for (const g of eff.candidates) {
        const peek = await this.o.counters.peek(claims.sub, callLimits([g], call.tool, cls), total);
        if (peek.ok) {
          chosen = g;
          break;
        }
        blockedBy ??= peek.name;
      }
      if (!chosen) {
        return deny(
          blockedBy === "#total" ? "budget" : "cap",
          blockedBy === "#total" ? "run tool-call budget exhausted" : "per-run call cap reached",
        );
      }
      const limits = callLimits([chosen], call.tool, cls);
      const constraints = { ...chosen.constraints };

      // 9. approval or policy receipt
      let receiptId: string | undefined;
      let cardId: string | undefined;
      if (reserved) {
        // A card belongs to the token that asked (F10): the run and employee alone are not enough,
        // because the issuer can mint another token for the same pair.
        const who = { runId: claims.sub, employeeId: claims.employeeId, tokenId: claims.jti };
        cardId = call.approvalCardId;
        if (cardId === undefined) {
          const live = await this.o.approvals.findLiveForCall(claims.sub, call.tool, argsHash, {
            employeeId: who.employeeId,
            tokenId: who.tokenId,
          });
          if (live?.status === "approved") cardId = live.id;
          else if (live) return needsApproval(live.id, "awaiting human approval");
        }
        if (cardId === undefined) {
          const pending = (await this.o.approvals.list({ status: "pending" })).filter(
            (c) => c.requestedBy === claims.sub,
          );
          if (pending.length >= this.maxPending)
            return deny("too-many-cards", "too many approvals are pending for this run");
          const card = await this.o.approvals.requestForCall(call, claims);
          return needsApproval(card.id, `${cls} actions need human approval`);
        }
        const card = await this.o.approvals.get(cardId);
        if (!card)
          return deny("approval", "unknown approval card", { cardId: cap(String(cardId), 128) });
        if (card.requestedBy !== claims.sub)
          return deny("approval", "approval card belongs to a different run", { cardId });
        if (card.status === "pending") {
          // A card another token of this run asked for is not this caller's to wait on (F10). A
          // card in any other state goes to `redeem`, which says why in its own order: consumed,
          // denied or expired first, then whose it is.
          if (!(await this.o.approvals.isBoundTo(card.id, who)))
            return deny("approval", "approval card belongs to a different employee or token", {
              cardId,
            });
          return needsApproval(card.id, "awaiting human approval");
        }
        try {
          const receipt = await this.o.approvals.redeem(card.id, call.tool, call.args, who);
          await this.o.receipts.consume(receipt, call.tool, call.args);
          receiptId = receipt.id;
        } catch (e) {
          if (e instanceof ApprovalError || e instanceof ReceiptError)
            return deny("approval", e.message, { cardId });
          throw e;
        }
      } else if (cls === "write-external") {
        try {
          const receipt = await this.o.receipts.mint({
            tool: call.tool,
            args: call.args,
            actionClass: cls,
          });
          await this.o.receipts.consume(receipt, call.tool, call.args);
          receiptId = receipt.id;
        } catch (e) {
          if (e instanceof ReceiptError) return deny("receipt", e.message);
          throw e;
        }
      }

      // 10. commit caps
      const take = await this.o.counters.take(claims.sub, limits, total);
      if (!take.ok) {
        return deny("cap", "per-run call cap reached", { ...(receiptId ? { receiptId } : {}) });
      }

      // 11. allow
      await this.o.audit.append({
        actor: "gateway",
        action: "gateway.allow",
        subject: claims.sub,
        data: {
          mode,
          code: "allow",
          reason: "allowed",
          tool: call.tool,
          class: cls,
          argsHash,
          tainted: taint.tainted,
          ...(receiptId ? { receiptId } : {}),
          ...(cardId ? { cardId } : {}),
        },
      });
      return {
        kind: "allow",
        claims,
        actionClass: cls,
        constraints,
        args: parsedArgs,
        ...(receiptId ? { receiptId } : {}),
      };
    });
  }
}
