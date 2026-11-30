/**
 * Failure-loop guard and tool pruning.
 *
 * The guard stops a run that keeps doing the same thing and failing: the same tool with the same
 * arguments failing repeatedly (default three times), or several denied calls in a row (a model
 * fighting the gateway, or a revoked token). The loop turns a trip into a `failure` outcome with
 * reason `loop-guard` and emits a `guard` event, so the org layer can escalate instead of paying
 * for more turns.
 *
 * Pruning drops tool specs the model has not used from later requests to save context. It is
 * opt-in, never removes a tool the skill requires or one already used in the conversation, and can
 * be wrong (a tool needed late in a run is gone), so it is off by default.
 */
import { hashArgs, type ToolSpec } from "@hades/schemas";

export interface GuardOptions {
  /** Identical failures (same tool, same arguments, same kind) before the guard trips. Default 3. */
  maxIdenticalFailures?: number;
  /** Denied results in a row, whatever the tool, before the guard trips. Default 5. 0 disables. */
  maxConsecutiveDenials?: number;
}

export interface GuardTrip {
  reason: "identical-failures" | "consecutive-denials";
  tool: string;
  failures: number;
}

export type FailureKind = "error" | "denied";

export class FailureGuard {
  private readonly counts = new Map<string, number>();
  private denials = 0;
  private readonly maxIdentical: number;
  private readonly maxDenials: number;

  constructor(o: GuardOptions = {}) {
    this.maxIdentical = Math.max(1, Math.floor(o.maxIdenticalFailures ?? 3));
    this.maxDenials = Math.max(0, Math.floor(o.maxConsecutiveDenials ?? 5));
  }

  /** Key for "the same call": tool plus a hash of the exact arguments. */
  static keyFor(tool: string, args: unknown): string {
    try {
      return hashArgs(tool, args);
    } catch {
      // Arguments canonical JSON cannot represent: fall back to the tool alone.
      return `${tool}:unhashable`;
    }
  }

  /** Record one finished call. Returns a trip when a threshold is reached. */
  record(
    call: { tool: string; args: unknown },
    outcome: { ok: true } | { ok: false; kind: FailureKind },
  ): GuardTrip | undefined {
    const key = FailureGuard.keyFor(call.tool, call.args);
    if (outcome.ok) {
      // A success of the same call clears its own streak and the denial streak.
      for (const k of [...this.counts.keys()]) if (k.endsWith(`|${key}`)) this.counts.delete(k);
      this.denials = 0;
      return undefined;
    }
    const k = `${outcome.kind}|${key}`;
    const n = (this.counts.get(k) ?? 0) + 1;
    this.counts.set(k, n);
    if (outcome.kind === "denied") this.denials++;
    else this.denials = 0;
    if (n >= this.maxIdentical)
      return { reason: "identical-failures", tool: call.tool, failures: n };
    if (this.maxDenials > 0 && this.denials >= this.maxDenials)
      return { reason: "consecutive-denials", tool: call.tool, failures: this.denials };
    return undefined;
  }
}

export interface PruneOptions {
  /** Prune only once this many model turns have happened. */
  afterTurns: number;
  turn: number;
  /** Tools the run's skills require. Never removed. */
  required?: ReadonlySet<string>;
  /** Tools already called in this run. Never removed (the history refers to them). */
  used: ReadonlySet<string>;
  /** Tools that are never pruned for another reason (for example `search_archive`). */
  pinned?: ReadonlySet<string>;
}

/** Specs to send to the model this turn. Order is preserved. */
export function pruneTools(specs: readonly ToolSpec[], o: PruneOptions): ToolSpec[] {
  if (o.turn <= o.afterTurns) return [...specs];
  return specs.filter(
    (s) => o.required?.has(s.name) || o.used.has(s.name) || o.pinned?.has(s.name) === true,
  );
}
