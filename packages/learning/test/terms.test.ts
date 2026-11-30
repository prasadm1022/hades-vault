import type { Executor } from "@hades/schemas";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_TERMS,
  DEFAULT_TERMS_ROWS,
  TermsRow,
  TermsTable,
  canRecordForLearning,
} from "../src/terms";

const ex = (provider: string, plan: string, kind: Executor["kind"] = "teacher"): Executor => ({
  kind,
  provider,
  plan,
  model: "m",
});

describe("terms table", () => {
  it("covers Claude Code, Codex, Qoder and open-weight teachers", () => {
    const providers = new Set(DEFAULT_TERMS_ROWS.map((r) => r.provider));
    for (const p of ["claude-code", "codex", "qoder", "open-weight"])
      expect(providers).toContain(p);
  });

  it("defaults every closed provider to counselApproved false and unknown legal facts", () => {
    const closed = DEFAULT_TERMS_ROWS.filter((r) => r.kind === "closed");
    expect(closed.length).toBeGreaterThanOrEqual(6);
    for (const r of closed) {
      expect(r.counselApproved).toBe(false);
      expect(r.allowedByDefault).toBe(false);
      expect(r.automationAllowed).toBe("unknown");
      expect(r.distillationAllowed).toBe("unknown");
    }
  });

  it("cites a source URL and an as-of date for every row", () => {
    for (const r of DEFAULT_TERMS_ROWS) {
      expect(() => new URL(r.sourceUrl)).not.toThrow();
      expect(r.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    const { sourceUrl: _drop, ...noUrl } = DEFAULT_TERMS_ROWS[0] as TermsRow;
    expect(TermsRow.safeParse(noUrl).success).toBe(false);
    expect(TermsRow.safeParse({ ...DEFAULT_TERMS_ROWS[0], asOf: "yesterday" }).success).toBe(false);
  });

  it("refuses a closed row that is allowed by default, and an approval without a sign-off", () => {
    const base = DEFAULT_TERMS_ROWS[0] as TermsRow;
    expect(TermsRow.safeParse({ ...base, allowedByDefault: true }).success).toBe(false);
    expect(TermsRow.safeParse({ ...base, counselApproved: true }).success).toBe(false);
    expect(
      TermsRow.safeParse({
        ...base,
        counselApproved: true,
        counselApprovedAt: "2026-12-01T00:00:00.000Z",
      }).success,
    ).toBe(false);
  });

  it("refuses duplicate rows", () => {
    const r = DEFAULT_TERMS_ROWS[0] as TermsRow;
    expect(() => new TermsTable([r, { ...r }])).toThrow(/duplicate/);
  });
});

describe("canRecordForLearning", () => {
  it("blocks every closed provider and plan by default, with a reason that names the source", () => {
    for (const r of DEFAULT_TERMS_ROWS.filter((x) => x.kind === "closed")) {
      const d = canRecordForLearning(ex(r.provider, r.plan));
      expect(d.allowed).toBe(false);
      if (!d.allowed) {
        expect(d.reason).toMatch(/counsel has not approved/);
        expect(d.reason).toContain(r.sourceUrl);
      }
    }
  });

  it("allows open-weight self-hosted and company-generated work by default", () => {
    expect(canRecordForLearning(ex("open-weight", "self-hosted"))).toMatchObject({
      allowed: true,
      basis: "open-weight",
    });
    expect(canRecordForLearning(ex("hades-own", "any", "own"))).toMatchObject({
      allowed: true,
      basis: "company-generated",
    });
    expect(canRecordForLearning(ex("company", "own-brain"))).toMatchObject({
      allowed: true,
      basis: "company-generated",
    });
  });

  it("treats an open-weight model hosted by a third party like a closed provider", () => {
    const d = canRecordForLearning(ex("open-weight", "hosted"));
    expect(d.allowed).toBe(false);
  });

  it("blocks unknown providers and plans (fail closed)", () => {
    for (const e of [ex("mystery-ai", "api"), ex("claude-code", "free"), ex("", "")]) {
      const d = canRecordForLearning(e);
      expect(d.allowed).toBe(false);
    }
    const d = canRecordForLearning(ex("mystery-ai", "api"));
    expect(!d.allowed && d.reason).toMatch(/no terms row/);
  });

  it("does not let a closed teacher pass as company work by labelling it own", () => {
    expect(canRecordForLearning(ex("claude-code", "api", "own")).allowed).toBe(false);
    expect(canRecordForLearning(ex("Claude-Code ", " API", "own")).allowed).toBe(false);
  });

  it("matches provider and plan case-insensitively", () => {
    expect(canRecordForLearning(ex("OPEN-WEIGHT", "Self-Hosted")).allowed).toBe(true);
  });

  it("allows a closed provider only after a recorded counsel approval", () => {
    const table = DEFAULT_TERMS.withApproval({
      provider: "claude-code",
      plan: "api",
      approvedAt: "2026-12-05T00:00:00.000Z",
      ref: "counsel-memo-2026-12-05",
    });
    expect(table.canRecord(ex("claude-code", "api"))).toMatchObject({
      allowed: true,
      basis: "counsel-approved",
    });
    // Only that provider and plan; the shared default table is untouched.
    expect(table.canRecord(ex("claude-code", "subscription")).allowed).toBe(false);
    expect(canRecordForLearning(ex("claude-code", "api")).allowed).toBe(false);
    expect(() =>
      DEFAULT_TERMS.withApproval({
        provider: "nope",
        plan: "x",
        approvedAt: "2026-12-05T00:00:00.000Z",
        ref: "r",
      }),
    ).toThrow(/no terms row/);
  });

  it("ignores an approval that is older than the last look at the terms", () => {
    const stale = new TermsTable([
      {
        ...(DEFAULT_TERMS_ROWS[0] as TermsRow),
        counselApproved: true,
        counselApprovedAt: "2026-01-01T00:00:00.000Z",
        approvalRef: "memo-1",
      },
    ]);
    const d = stale.canRecord(ex("claude-code", "api"));
    expect(d.allowed).toBe(false);
    expect(!d.allowed && d.reason).toMatch(/review again/);
  });

  it("blocks when the terms forbid distillation, even after approval", () => {
    const row = {
      ...(DEFAULT_TERMS_ROWS[0] as TermsRow),
      distillationAllowed: "no" as const,
      counselApproved: true,
      counselApprovedAt: "2026-12-05T00:00:00.000Z",
      approvalRef: "memo-2",
    };
    const d = new TermsTable([row]).canRecord(ex("claude-code", "api"));
    expect(d.allowed).toBe(false);
    expect(!d.allowed && d.reason).toMatch(/forbid distillation/);
  });

  it("rejects a malformed executor", () => {
    const d = canRecordForLearning({ kind: "teacher", provider: 3 } as unknown as Executor);
    expect(d.allowed).toBe(false);
  });
});
