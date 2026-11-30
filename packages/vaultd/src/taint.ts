/**
 * Per-run taint, tracked inside vaultd and keyed by the token's `sub` (the run id).
 *
 * Taint is monotonic: `observe` only ever adds. The token's `taint` claim is only the starting
 * value, merged in once per token (by jti), so an old token cannot re-taint a run a human has
 * cleared, and a fresh "clean" token cannot clear a tainted run. Clearing needs a human with a
 * step-up proof.
 */
import {
  CLEAN_TAINT,
  mergeTaint,
  Taint,
  type AuditPort,
  type CapabilityClaims,
  type ClockPort,
} from "@hades/schemas";
import { StepUpError } from "./errors";
import type { PresenceVerifier } from "./stepup";
import { Mutex, type Store } from "./store";

interface TaintRecord {
  taint: Taint;
  seenJti: string[];
  clearedBy?: string;
  clearedAt?: string;
}

const MAX_SOURCES = 64;
const MAX_JTI = 256;

const key = (runId: string): string => `taint/${runId}`;

/** Read and raise taint. Given to the gateway and the egress broker. */
export interface TaintReader {
  current(claims: CapabilityClaims): Promise<Taint>;
  observe(runId: string, taint: Taint): Promise<Taint>;
}

export class TaintTracker implements TaintReader {
  private readonly lock = new Mutex();

  constructor(
    private readonly deps: {
      store: Store;
      audit: AuditPort;
      clock: ClockPort;
      presence: PresenceVerifier;
    },
  ) {}

  private async load(runId: string): Promise<TaintRecord | undefined> {
    const r = await this.deps.store.get<TaintRecord>(key(runId));
    if (r === undefined) return undefined;
    const t = Taint.safeParse(r.taint);
    // A corrupt record fails closed as tainted.
    if (!t.success || !Array.isArray(r.seenJti))
      return { taint: { tainted: true, sources: ["vaultd:corrupt-taint-record"] }, seenJti: [] };
    return { ...r, taint: t.data };
  }

  /** The run's taint, seeding it from this token's claim the first time the token is seen. */
  async current(claims: CapabilityClaims): Promise<Taint> {
    return this.lock.run(async () => {
      const rec = (await this.load(claims.sub)) ?? { taint: CLEAN_TAINT, seenJti: [] };
      if (rec.seenJti.includes(claims.jti)) return rec.taint;
      const next: TaintRecord = {
        ...rec,
        taint: capSources(mergeTaint(rec.taint, claims.taint)),
        seenJti: [...rec.seenJti, claims.jti].slice(-MAX_JTI),
      };
      await this.deps.store.put(key(claims.sub), next);
      return next.taint;
    });
  }

  /** Raise a run's taint (never lowers it). */
  async observe(runId: string, taint: Taint): Promise<Taint> {
    const t = Taint.parse(taint);
    return this.lock.run(async () => {
      const rec = (await this.load(runId)) ?? { taint: CLEAN_TAINT, seenJti: [] };
      const merged = capSources(mergeTaint(rec.taint, t));
      if (merged.tainted && !rec.taint.tainted) {
        await this.deps.audit.append({
          actor: "vaultd",
          action: "taint.raised",
          subject: runId,
          data: { sources: merged.sources },
        });
      }
      await this.deps.store.put(key(runId), { ...rec, taint: merged });
      return merged;
    });
  }

  async get(runId: string): Promise<Taint> {
    return (await this.load(runId))?.taint ?? CLEAN_TAINT;
  }

  /** Clear a run's taint. Human only: requires a step-up proof for `by`. Audited either way. */
  async clear(runId: string, by: string, stepUp: unknown): Promise<void> {
    const r = await this.deps.presence.verify(by, stepUp);
    if (!r.ok) {
      await this.deps.audit.append({
        actor: by,
        action: "taint.clear-refused",
        subject: runId,
        data: { reason: r.reason },
      });
      throw new StepUpError(`step-up failed: ${r.reason}`);
    }
    await this.lock.run(async () => {
      const rec = (await this.load(runId)) ?? { taint: CLEAN_TAINT, seenJti: [] };
      await this.deps.store.put(key(runId), {
        ...rec,
        taint: CLEAN_TAINT,
        clearedBy: by,
        clearedAt: this.deps.clock.now().toISOString(),
      } satisfies TaintRecord);
      await this.deps.audit.append({
        actor: by,
        action: "taint.cleared",
        subject: runId,
        data: { previous: rec.taint.sources },
      });
    });
  }
}

function capSources(t: Taint): Taint {
  if (t.sources.length <= MAX_SOURCES) return t;
  return {
    tainted: t.tainted,
    sources: [...t.sources.slice(0, MAX_SOURCES - 1), "vaultd:more-sources"],
  };
}
