import { Executor, ProviderTerms } from "@hades/schemas";
import { z } from "zod";
import { fail } from "./errors";

/*
 * HV-005: the provider terms table and the recording gate.
 *
 * This file does not summarise anyone's terms. A row says where the terms live (a source URL), when
 * a human last looked (an as-of date) and whether counsel has approved recording that provider and
 * plan for learning. Every closed provider starts unapproved, and the facts that counsel has to
 * decide (automation, distillation) start as "unknown". See knowledge/policies/provider-terms.md.
 */

export const TermsKind = z.enum(["closed", "open-weight", "company"]);
export type TermsKind = z.infer<typeof TermsKind>;

export const TermsRow = ProviderTerms.extend({
  kind: TermsKind,
  /** Where the terms live. Required on every row. */
  sourceUrl: z.url(),
  /** Date (YYYY-MM-DD) the source was last looked at. An approval older than this is stale. */
  asOf: z.iso.date(),
  /** Open-weight and company-generated work may be recorded without counsel. Never true for closed rows. */
  allowedByDefault: z.boolean().default(false),
  /** Pointer to the written counsel sign-off. Required when `counselApproved` is true. */
  approvalRef: z.string().min(1).max(200).optional(),
}).superRefine((row, ctx) => {
  if (row.kind === "closed" && row.allowedByDefault) {
    ctx.addIssue({ code: "custom", message: "a closed provider is never allowed by default" });
  }
  if (row.counselApproved && (!row.counselApprovedAt || !row.approvalRef)) {
    ctx.addIssue({
      code: "custom",
      message: "counselApproved needs counselApprovedAt and approvalRef (the written sign-off)",
    });
  }
});
export type TermsRow = z.infer<typeof TermsRow>;

export type RecordingDecision =
  | {
      allowed: true;
      basis: "open-weight" | "company-generated" | "counsel-approved";
      row?: TermsRow;
    }
  | { allowed: false; reason: string; row?: TermsRow };

const AS_OF = "2026-11-30";
const POLICY_URL =
  "https://github.com/prasadm1022/hades-vault/blob/main/knowledge/policies/provider-terms.md";
const UNREVIEWED =
  "Not reviewed by counsel (HV-006). automationAllowed and distillationAllowed are left unknown on purpose; plan names are this repository's own labels.";

const closed = (provider: string, plan: string, sourceUrl: string, notes = ""): TermsRow =>
  TermsRow.parse({
    provider,
    plan,
    kind: "closed",
    automationAllowed: "unknown",
    distillationAllowed: "unknown",
    counselApproved: false,
    sourceUrl,
    asOf: AS_OF,
    notes: `${UNREVIEWED} ${notes}`.trim(),
  });

const ANTHROPIC_COMMERCIAL = "https://www.anthropic.com/legal/commercial-terms";
const ANTHROPIC_CONSUMER = "https://www.anthropic.com/legal/consumer-terms";
const OPENAI_BUSINESS = "https://openai.com/policies/business-terms/";
const OPENAI_CONSUMER = "https://openai.com/policies/terms-of-use/";

/**
 * The default table. Plan labels: `api` is a pay-per-token key, `subscription` an individual paid
 * seat, `enterprise` an organisation agreement. Unknown provider/plan pairs have no row and are blocked.
 */
export const DEFAULT_TERMS_ROWS: readonly TermsRow[] = [
  closed("claude-code", "api", ANTHROPIC_COMMERCIAL),
  closed("claude-code", "subscription", ANTHROPIC_CONSUMER),
  closed("claude-code", "enterprise", ANTHROPIC_COMMERCIAL),
  closed("codex", "api", OPENAI_BUSINESS),
  closed("codex", "subscription", OPENAI_CONSUMER),
  closed("codex", "enterprise", OPENAI_BUSINESS),
  closed(
    "qoder",
    "subscription",
    "https://qoder.com/",
    "The terms page URL is the site root until counsel confirms the exact page.",
  ),
  closed(
    "qoder",
    "enterprise",
    "https://qoder.com/",
    "The terms page URL is the site root until counsel confirms the exact page.",
  ),
  TermsRow.parse({
    provider: "open-weight",
    plan: "self-hosted",
    kind: "open-weight",
    automationAllowed: "yes",
    distillationAllowed: "unknown",
    counselApproved: false,
    allowedByDefault: true,
    sourceUrl: "https://huggingface.co/docs/hub/repositories-licenses",
    asOf: AS_OF,
    notes:
      "Weights run on infrastructure the company controls. Each model's own licence still applies (attribution, output-use limits); check it before training weights on a model's output.",
  }),
  TermsRow.parse({
    provider: "open-weight",
    plan: "hosted",
    kind: "open-weight",
    automationAllowed: "unknown",
    distillationAllowed: "unknown",
    counselApproved: false,
    allowedByDefault: false,
    sourceUrl: "https://huggingface.co/docs/hub/repositories-licenses",
    asOf: AS_OF,
    notes:
      "An open-weight model served by a third party: the host's terms apply on top of the model licence, so it needs counsel like a closed provider.",
  }),
  TermsRow.parse({
    provider: "company",
    plan: "own-brain",
    kind: "company",
    automationAllowed: "yes",
    distillationAllowed: "yes",
    counselApproved: false,
    allowedByDefault: true,
    sourceUrl: POLICY_URL,
    asOf: AS_OF,
    notes: "Work generated by the company's own employees and models, and human labels.",
  }),
];

const norm = (s: string): string => s.trim().toLowerCase();
const rowKey = (provider: string, plan: string): string => `${norm(provider)}|${norm(plan)}`;

export class TermsTable {
  private readonly rows = new Map<string, TermsRow>();

  /** Rows are validated; a duplicate provider and plan is refused so the answer never depends on order. */
  constructor(rows: readonly unknown[] = DEFAULT_TERMS_ROWS) {
    for (const r of rows) {
      const row = TermsRow.parse(r);
      const key = rowKey(row.provider, row.plan);
      if (this.rows.has(key)) fail("invalid-input", `duplicate terms row for ${key}`);
      this.rows.set(key, row);
    }
  }

  get(provider: string, plan: string): TermsRow | undefined {
    return this.rows.get(rowKey(provider, plan));
  }

  list(): TermsRow[] {
    return [...this.rows.values()];
  }

  /**
   * A new table with one row marked counsel-approved. The caller passes the approval time and the
   * reference to the written sign-off; nothing here can approve on counsel's behalf.
   */
  withApproval(a: { provider: string; plan: string; approvedAt: string; ref: string }): TermsTable {
    const row = this.get(a.provider, a.plan);
    if (!row) return fail("not-found", `no terms row for ${a.provider} / ${a.plan}`);
    const next = TermsRow.parse({
      ...row,
      counselApproved: true,
      counselApprovedAt: a.approvedAt,
      approvalRef: a.ref,
    });
    return new TermsTable(this.list().map((r) => (r === row ? next : r)));
  }

  /** May a run by this executor be recorded for learning? */
  canRecord(executor: Executor): RecordingDecision {
    const parsed = Executor.safeParse(executor);
    if (!parsed.success) return { allowed: false, reason: "executor is not well formed" };
    const ex = parsed.data;
    const row = this.get(ex.provider, ex.plan);

    if (row?.kind === "closed") {
      // A closed row decides even if the run claims to be company work: relabelling a teacher does not help.
      return this.closedDecision(row);
    }
    if (ex.kind === "own") {
      return { allowed: true, basis: "company-generated", ...(row ? { row } : {}) };
    }
    if (!row) {
      return {
        allowed: false,
        reason: `no terms row for provider "${ex.provider}" plan "${ex.plan}"; unknown providers are blocked until counsel approves them (HV-006)`,
      };
    }
    if (row.automationAllowed === "no" || row.distillationAllowed === "no") {
      return {
        allowed: false,
        row,
        reason: `terms for ${row.provider} / ${row.plan} forbid ${row.distillationAllowed === "no" ? "distillation" : "automation"} (source ${row.sourceUrl}, as of ${row.asOf})`,
      };
    }
    if (row.allowedByDefault) {
      return {
        allowed: true,
        basis: row.kind === "company" ? "company-generated" : "open-weight",
        row,
      };
    }
    return this.closedDecision(row);
  }

  private closedDecision(row: TermsRow): RecordingDecision {
    const where = `${row.provider} / ${row.plan} (source ${row.sourceUrl}, as of ${row.asOf})`;
    if (row.automationAllowed === "no" || row.distillationAllowed === "no") {
      return {
        allowed: false,
        row,
        reason: `terms for ${where} forbid ${row.distillationAllowed === "no" ? "distillation" : "automation"}`,
      };
    }
    if (!row.counselApproved || !row.counselApprovedAt) {
      return {
        allowed: false,
        row,
        reason: `counsel has not approved recording ${where} for learning (HV-006)`,
      };
    }
    if (Date.parse(row.counselApprovedAt) < Date.parse(`${row.asOf}T00:00:00Z`)) {
      return {
        allowed: false,
        row,
        reason: `counsel approved ${where} on ${row.counselApprovedAt}, before the terms were looked at again on ${row.asOf}; counsel must review again`,
      };
    }
    return { allowed: true, basis: "counsel-approved", row };
  }
}

export const DEFAULT_TERMS = new TermsTable();

/** The recording gate: closed providers are blocked until counsel approves that provider and plan. */
export const canRecordForLearning = (
  executor: Executor,
  table: TermsTable = DEFAULT_TERMS,
): RecordingDecision => table.canRecord(executor);
