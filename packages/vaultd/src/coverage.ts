/**
 * Receipt coverage: prove from the audit log alone that every external write carried a valid,
 * single-use receipt. The gate suite (HV-046) calls this on the log of a whole run.
 *
 * An "external write" is a `gateway.allow` entry whose class is write-external or reserved, or an
 * `egress.fetch` entry with a non-read method. For each one the log must contain, in order:
 *   receipt.minted (same tool, argsHash, class) -> receipt.consumed (exactly once) -> the allow
 * and, for reserved classes, an approval.approved for the receipt's card plus the
 * approval.redeemed that links that card to this receipt. A receipt id may back only one allow.
 * Every `gateway.executed` entry of an external class must follow its allow entry.
 */
import { isReserved, type ActionClass, type AuditEntry } from "@hades/schemas";

export interface CoverageProblem {
  seq: number;
  tool?: string;
  reason: string;
}

export interface CoverageReport {
  externalWrites: number;
  covered: number;
  ratio: number;
  ok: boolean;
  problems: CoverageProblem[];
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export function receiptCoverage(entries: readonly AuditEntry[]): CoverageReport {
  const minted = new Map<string, AuditEntry>();
  const consumed = new Map<string, AuditEntry[]>();
  const approved = new Map<string, AuditEntry>();
  const redeemed = new Map<string, AuditEntry>(); // receiptId -> redeemed entry
  for (const e of entries) {
    const d = e.data;
    if (e.action === "receipt.minted" && str(d.receiptId)) minted.set(d.receiptId as string, e);
    else if (e.action === "receipt.consumed" && str(d.receiptId)) {
      const k = d.receiptId as string;
      consumed.set(k, [...(consumed.get(k) ?? []), e]);
    } else if (e.action === "approval.approved" && str(d.cardId))
      approved.set(d.cardId as string, e);
    else if (e.action === "approval.redeemed" && str(d.receiptId))
      redeemed.set(d.receiptId as string, e);
  }

  const problems: CoverageProblem[] = [];
  const usedBy = new Map<string, number>();
  const allowed = new Map<string, AuditEntry>();
  let total = 0;
  let covered = 0;

  const check = (
    e: AuditEntry,
    tool: string | undefined,
    cls: ActionClass | undefined,
    receiptId: string | undefined,
    viaAllow: boolean,
  ): void => {
    total += 1;
    const fail = (reason: string): void => {
      problems.push({ seq: e.seq, ...(tool ? { tool } : {}), reason });
    };
    if (!receiptId) return fail("no receipt id recorded");
    const m = minted.get(receiptId);
    if (!m) return fail("receipt was never minted");
    const cs = consumed.get(receiptId) ?? [];
    if (cs.length !== 1)
      return fail(
        cs.length === 0 ? "receipt was never consumed" : "receipt was consumed more than once",
      );
    const c = cs[0] as AuditEntry;
    if (m.seq >= c.seq || (viaAllow && c.seq >= e.seq))
      return fail("receipt events are out of order");
    if (tool && (m.data.tool !== tool || c.data.tool !== tool))
      return fail("receipt is for a different tool");
    if (viaAllow) {
      const h = str(e.data.argsHash);
      if (!h || m.data.argsHash !== h || c.data.argsHash !== h)
        return fail("receipt is for different arguments");
      if (cls && m.data.class !== cls) return fail("receipt is for a different class");
      usedBy.set(receiptId, (usedBy.get(receiptId) ?? 0) + 1);
      if ((usedBy.get(receiptId) as number) > 1) return fail("receipt backs more than one call");
      allowed.set(receiptId, e);
    }
    if (cls && isReserved(cls)) {
      const card = str(m.data.cardId);
      if (!card) return fail("reserved action without an approval card");
      const a = approved.get(card);
      if (!a || a.seq >= m.seq) return fail("card was not approved before the receipt");
      const r = redeemed.get(receiptId);
      if (!r || r.data.cardId !== card) return fail("card was not redeemed into this receipt");
    }
    covered += 1;
  };

  for (const e of entries) {
    if (e.action === "gateway.allow") {
      const cls = str(e.data.class) as ActionClass | undefined;
      if (cls === "write-external" || (cls !== undefined && isReserved(cls))) {
        check(e, str(e.data.tool), cls, str(e.data.receiptId), true);
      }
    }
  }
  for (const e of entries) {
    if (e.action === "gateway.executed") {
      const cls = str(e.data.class) as ActionClass | undefined;
      if (cls === "write-external" || (cls !== undefined && isReserved(cls))) {
        const id = str(e.data.receiptId);
        const a = id ? allowed.get(id) : undefined;
        if (!id || !a || a.seq >= e.seq) {
          total += 1;
          problems.push({
            seq: e.seq,
            ...(str(e.data.tool) ? { tool: str(e.data.tool) as string } : {}),
            reason: "execution without a matching allow",
          });
        }
      }
    } else if (e.action === "egress.fetch") {
      const method = str(e.data.method);
      if (method && !["GET", "HEAD"].includes(method)) {
        const id = str(e.data.receiptId);
        const a = id ? allowed.get(id) : undefined;
        if (!id || !a || a.seq >= e.seq) {
          total += 1;
          problems.push({ seq: e.seq, reason: "external HTTP write without a matching allow" });
        }
      }
    }
  }
  return {
    externalWrites: total,
    covered,
    ratio: total === 0 ? 1 : covered / total,
    ok: problems.length === 0,
    problems,
  };
}
