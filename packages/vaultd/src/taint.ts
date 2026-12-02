/**
 * Taint, tracked inside vaultd at three levels (finding F2):
 *
 * - **the run**, keyed by the token's `sub`. The token's `taint` claim only seeds it, once per
 *   token (by jti), so an old token cannot re-taint a run a human has cleared.
 * - **the work**: the ticket, or the employee when a token has no ticket. Run ids are cheap to
 *   mint, so a run that saw hostile content leaves a history entry (run, employee, sources) on
 *   its ticket, and every token issued for that ticket afterwards is tainted whatever taint was
 *   requested. A fresh run id, a different employee or a "clean" request launders nothing.
 * - **the history** stays after a clear, marked with who cleared it, so an approval card can show
 *   a human that the work was tainted earlier.
 *
 * Taint is monotonic: `observe` only ever adds. Only `clear`, which needs a human with a step-up
 * proof, lowers it.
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

/** Who a taint belongs to. Only `runId` is required; the rest attach it to the run's work. */
export interface TaintScope {
  runId: string;
  ticketId?: string | undefined;
  employeeId?: string | undefined;
}

/** The scope a token's claims name. */
export const scopeOf = (c: CapabilityClaims): TaintScope => ({
  runId: c.sub,
  employeeId: c.employeeId,
  ...(c.ticketId !== undefined ? { ticketId: c.ticketId } : {}),
});

interface TaintRecord {
  taint: Taint;
  seenJti: string[];
  ticketId?: string;
  employeeId?: string;
  clearedBy?: string;
  clearedAt?: string;
  /** Earlier taint that a human cleared, newest last. */
  history?: Array<{ sources: string[]; clearedBy: string; clearedAt: string }>;
}

interface HistoryEntry {
  runId: string;
  employeeId: string;
  sources: string[];
  at: string;
  cleared?: { by: string; at: string };
}

/** The ticket's (or, without a ticket, the employee's) taint history. */
interface WorkRecord {
  entries: HistoryEntry[];
}

const MAX_SOURCES = 64;
const MAX_JTI = 256;
const MAX_ENTRIES = 64;
const MAX_RUN_HISTORY = 8;

const key = (runId: string): string => `taint/${runId}`;
const workKey = (w: {
  ticketId?: string | undefined;
  employeeId?: string | undefined;
}): string | undefined =>
  w.ticketId !== undefined
    ? `taint-work/ticket/${w.ticketId}`
    : w.employeeId !== undefined
      ? `taint-work/employee/${w.employeeId}`
      : undefined;

/** Read and raise taint. Given to the gateway and the egress broker. */
export interface TaintReader {
  current(claims: CapabilityClaims): Promise<Taint>;
  observe(who: string | TaintScope, taint: Taint): Promise<Taint>;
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

  private async loadWork(k: string): Promise<WorkRecord> {
    const r = await this.deps.store.get<WorkRecord>(k);
    if (r === undefined) return { entries: [] };
    const ok =
      Array.isArray(r.entries) &&
      r.entries.every(
        (e) =>
          typeof e?.runId === "string" &&
          typeof e.employeeId === "string" &&
          Array.isArray(e.sources) &&
          e.sources.every((s) => typeof s === "string"),
      );
    // An unreadable record is not a clean slate.
    if (!ok)
      return {
        entries: [
          {
            runId: "vaultd:corrupt-record",
            employeeId: "vaultd",
            sources: ["vaultd:corrupt-taint-record"],
            at: this.deps.clock.now().toISOString(),
          },
        ],
      };
    return r;
  }

  private static liveTaint(w: WorkRecord): Taint {
    const live = w.entries.filter((e) => e.cleared === undefined);
    return live.length === 0
      ? CLEAN_TAINT
      : capSources({ tainted: true, sources: [...new Set(live.flatMap((e) => e.sources))] });
  }

  /** The taint of the work a token is for: its ticket, or its employee when it has no ticket. */
  async scopeTaint(w: {
    ticketId?: string | undefined;
    employeeId?: string | undefined;
  }): Promise<Taint> {
    const k = workKey(w);
    return k === undefined ? CLEAN_TAINT : TaintTracker.liveTaint(await this.loadWork(k));
  }

  /** The run's taint, seeding it from this token's claim the first time the token is seen. */
  async current(claims: CapabilityClaims): Promise<Taint> {
    const own = await this.lock.run(async () => {
      const rec = (await this.load(claims.sub)) ?? { taint: CLEAN_TAINT, seenJti: [] };
      if (rec.seenJti.includes(claims.jti)) return rec.taint;
      const next: TaintRecord = {
        ...rec,
        taint: capSources(mergeTaint(rec.taint, claims.taint)),
        seenJti: [...rec.seenJti, claims.jti].slice(-MAX_JTI),
        ...(claims.ticketId !== undefined ? { ticketId: claims.ticketId } : {}),
        employeeId: claims.employeeId,
      };
      await this.deps.store.put(key(claims.sub), next);
      return next.taint;
    });
    // Work that was tainted after this token was issued taints it too; clearing the work lifts it.
    return capSources(mergeTaint(own, await this.scopeTaint(scopeOf(claims))));
  }

  /** Raise a run's taint (never lowers it) and leave an entry on the run's work. */
  async observe(who: string | TaintScope, taint: Taint): Promise<Taint> {
    const t = Taint.parse(taint);
    const scope: TaintScope = typeof who === "string" ? { runId: who } : who;
    const runId = scope.runId;
    return this.lock.run(async () => {
      const rec = (await this.load(runId)) ?? { taint: CLEAN_TAINT, seenJti: [] };
      const ticketId = scope.ticketId ?? rec.ticketId;
      const employeeId = scope.employeeId ?? rec.employeeId;
      const merged = capSources(mergeTaint(rec.taint, t));
      if (merged.tainted && !rec.taint.tainted) {
        await this.deps.audit.append({
          actor: "vaultd",
          action: "taint.raised",
          subject: runId,
          data: { sources: merged.sources },
        });
      }
      await this.deps.store.put(key(runId), {
        ...rec,
        taint: merged,
        ...(ticketId !== undefined ? { ticketId } : {}),
        ...(employeeId !== undefined ? { employeeId } : {}),
      } satisfies TaintRecord);
      const wk = workKey({ ticketId, employeeId });
      if (t.tainted && wk !== undefined) {
        await this.addEntry(wk, runId, employeeId ?? "unknown", t.sources);
      }
      return merged;
    });
  }

  /** Must run under the lock. */
  private async addEntry(
    wk: string,
    runId: string,
    employeeId: string,
    sources: string[],
  ): Promise<void> {
    const w = await this.loadWork(wk);
    const mine = w.entries.find(
      (e) => e.runId === runId && e.employeeId === employeeId && e.cleared === undefined,
    );
    if (mine) {
      mine.sources = [...new Set([...mine.sources, ...sources])].slice(0, MAX_SOURCES);
    } else {
      // History that a human already cleared is the first thing to make room for.
      while (w.entries.length >= MAX_ENTRIES) {
        const i = w.entries.findIndex((e) => e.cleared !== undefined);
        if (i < 0) break;
        w.entries.splice(i, 1);
      }
      const entry: HistoryEntry = {
        runId,
        employeeId,
        sources: [...new Set(sources)].slice(0, MAX_SOURCES),
        at: this.deps.clock.now().toISOString(),
      };
      if (w.entries.length >= MAX_ENTRIES) {
        // Every entry is live: fold the new sources into the newest one rather than lose them.
        const last = w.entries[w.entries.length - 1] as HistoryEntry;
        last.sources = [...new Set([...last.sources, ...entry.sources])].slice(0, MAX_SOURCES);
      } else w.entries.push(entry);
    }
    await this.deps.store.put(wk, w);
  }

  async get(runId: string): Promise<Taint> {
    return (await this.load(runId))?.taint ?? CLEAN_TAINT;
  }

  /**
   * What an approval card shows about taint history: the work's entries (who, which run, what,
   * and whether a human cleared it) and the run's own cleared taint. Empty when there is none.
   */
  async historyFacts(scope: TaintScope): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const wk = workKey(scope);
    if (wk !== undefined) {
      const w = await this.loadWork(wk);
      if (w.entries.length > 0) {
        out[scope.ticketId !== undefined ? "taint.ticket" : "taint.employee"] = w.entries
          .slice(-6)
          .map(
            (e) =>
              `${e.employeeId}/${e.runId}: ${e.sources.slice(0, 3).join(", ")}` +
              (e.cleared ? ` (cleared by ${e.cleared.by})` : " (NOT cleared)"),
          )
          .join("; ");
      }
    }
    const rec = await this.load(scope.runId);
    if (rec?.history?.length) {
      out["taint.run"] = rec.history
        .slice(-3)
        .map((h) => `${h.sources.slice(0, 3).join(", ")} (cleared by ${h.clearedBy})`)
        .join("; ");
    }
    return out;
  }

  /**
   * Clear a run's taint, and the history entries it left on its work. Human only: requires a
   * step-up proof for `by`. Audited either way. Entries stay as history, marked cleared.
   */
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
      const at = this.deps.clock.now().toISOString();
      const history = [
        ...(rec.history ?? []),
        ...(rec.taint.tainted
          ? [{ sources: rec.taint.sources, clearedBy: by, clearedAt: at }]
          : []),
      ].slice(-MAX_RUN_HISTORY);
      await this.deps.store.put(key(runId), {
        ...rec,
        taint: CLEAN_TAINT,
        clearedBy: by,
        clearedAt: at,
        history,
      } satisfies TaintRecord);
      const wk = workKey({ ticketId: rec.ticketId, employeeId: rec.employeeId });
      let clearedEntries = 0;
      if (wk !== undefined) {
        const w = await this.loadWork(wk);
        for (const e of w.entries) {
          if (e.runId === runId && e.cleared === undefined) {
            e.cleared = { by, at };
            clearedEntries++;
          }
        }
        if (clearedEntries > 0) await this.deps.store.put(wk, w);
      }
      await this.deps.audit.append({
        actor: by,
        action: "taint.cleared",
        subject: runId,
        data: { previous: rec.taint.sources, workEntries: clearedEntries },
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
