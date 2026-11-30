import {
  Evidence,
  Id,
  Sha256Hex,
  type DepartmentId,
  type Employee,
  type SopStage,
} from "@hades/schemas";
import { z } from "zod";
import { parseJsonObject } from "./modeljson";
import { PROJECT_MANAGER } from "./hr";
import { oneLine } from "./text";

export type EvidenceKind = Evidence["kind"];

export const SOP_STAGES: readonly SopStage[] = [
  "brief",
  "plan",
  "build",
  "verify",
  "review",
  "deliver",
  "retro",
];

export const nextStage = (s: SopStage): SopStage | undefined =>
  SOP_STAGES[SOP_STAGES.indexOf(s) + 1];

/** What proves a "verify" for departments whose work is not code. Everyone else needs a test run. */
export const VERIFY_EVIDENCE: Partial<Record<DepartmentId, EvidenceKind[]>> = {
  executive: ["report"],
  hr: ["report"],
  "research-development": ["citation"],
  security: ["scan"],
  "legal-compliance": ["report"],
  marketing: ["report"],
  "sales-support": ["report"],
};

/**
 * Evidence a stage needs before it may advance. Each inner list is one requirement, met by any one
 * of its kinds; every requirement must be met. Evidence from other stages or earlier attempts does
 * not count: it has to come from this attempt of this stage.
 */
export function stageGates(
  stage: SopStage,
  department: DepartmentId,
  /** Requirements a pack's SOP definition adds. They only ever add to the built-in gate. */
  extra: readonly (readonly EvidenceKind[])[] = [],
): EvidenceKind[][] {
  return [...builtinGates(stage, department), ...extra.map((anyOf) => [...anyOf])];
}

function builtinGates(stage: SopStage, department: DepartmentId): EvidenceKind[][] {
  switch (stage) {
    case "brief":
    case "plan":
    case "retro":
      return [["report"]];
    case "build":
      return [["diff", "report"]];
    case "verify":
      return [VERIFY_EVIDENCE[department] ?? ["test-run"]];
    case "review":
      return [["report"]];
    case "deliver":
      return [["diff", "report"]];
  }
}

/** The requirements not yet met by `evidence`. Empty means the stage may advance. */
export function missingEvidence(
  stage: SopStage,
  department: DepartmentId,
  evidence: readonly Pick<Evidence, "kind">[],
  extra: readonly (readonly EvidenceKind[])[] = [],
): EvidenceKind[][] {
  const have = new Set(evidence.map((e) => e.kind));
  return stageGates(stage, department, extra).filter((anyOf) => !anyOf.some((k) => have.has(k)));
}

export const canAdvance = (
  stage: SopStage,
  department: DepartmentId,
  evidence: readonly Pick<Evidence, "kind">[],
  extra: readonly (readonly EvidenceKind[])[] = [],
): boolean => missingEvidence(stage, department, evidence, extra).length === 0;

/** Where a failed verify or review sends the work: back to the build. Anything else retries in place. */
export const retryStage = (failed: SopStage): SopStage =>
  failed === "verify" || failed === "review" ? "build" : failed;

const REVIEW_ROLES = new Set([
  "reviewer",
  "citation-checker",
  "auditor",
  "learning-reviewer",
  "risk-analyst",
]);

/**
 * Who runs a stage. Preference lists fall back to the team lead, except review, which must be
 * someone other than the builder: with nobody independent the ticket escalates rather than lets a
 * builder review their own work.
 */
export function pickStageEmployee(
  stage: SopStage,
  members: readonly Employee[],
  leadId: Id,
  builderId?: Id,
  /** Roles a pack's SOP asks for first. A reviewer is still never the builder. */
  prefer: readonly string[] = [],
): Employee | undefined {
  const lead = members.find((m) => m.id === leadId);
  const by = (pred: (m: Employee) => boolean): Employee | undefined => members.find(pred);
  for (const roleId of prefer) {
    const hit = by((m) => m.roleId === roleId && (stage !== "review" || m.id !== builderId));
    if (hit) return hit;
  }
  switch (stage) {
    case "brief":
    case "deliver":
    case "retro":
      return lead;
    case "plan":
      return (
        by((m) => m.roleId === "architect") ??
        by(
          (m) =>
            m.roleId !== PROJECT_MANAGER && !REVIEW_ROLES.has(m.roleId) && m.roleId !== "tester",
        ) ??
        lead
      );
    case "build":
      return (
        by(
          (m) =>
            m.roleId !== PROJECT_MANAGER &&
            m.roleId !== "architect" &&
            !REVIEW_ROLES.has(m.roleId) &&
            m.roleId !== "tester",
        ) ??
        by((m) => m.roleId === "architect") ??
        lead
      );
    case "verify":
      return (
        by((m) => m.roleId === "tester") ??
        by((m) => m.roleId === "citation-checker") ??
        by((m) => m.roleId === "reviewer") ??
        lead
      );
    case "review":
      return (
        by((m) => m.roleId === "reviewer" && m.id !== builderId) ??
        by((m) => (REVIEW_ROLES.has(m.roleId) || m.roleId === "tester") && m.id !== builderId)
      );
  }
}

export const StageReport = z.object({
  verdict: z.enum(["pass", "fail"]),
  evidence: z
    .array(
      z.object({
        kind: Evidence.shape.kind,
        ref: z.string().trim().min(1).max(200),
        summary: z.string().trim().min(1).max(500),
        hash: Sha256Hex.optional(),
      }),
    )
    .max(20)
    .default([]),
  findings: z.array(z.string().max(500)).max(20).default([]),
  lessons: z.array(z.string().max(500)).max(10).default([]),
  breaches: z
    .array(z.object({ employeeId: Id.optional(), description: z.string().max(300) }))
    .max(5)
    .default([]),
});
export type StageReport = z.infer<typeof StageReport>;

/** The agent's closing JSON object, validated. Undefined when there is none or it is malformed. */
export function parseStageReport(finalText: string): StageReport | undefined {
  const raw = parseJsonObject(finalText);
  const parsed = StageReport.safeParse(raw);
  if (!parsed.success) return undefined;
  const r = parsed.data;
  return {
    ...r,
    evidence: r.evidence.map((e) => ({
      ...e,
      ref: oneLine(e.ref, 200),
      summary: oneLine(e.summary, 500),
    })),
    findings: r.findings.map((f) => oneLine(f, 500)),
    lessons: r.lessons.map((l) => oneLine(l, 500)).filter(Boolean),
    breaches: r.breaches.map((b) => ({ ...b, description: oneLine(b.description, 300) })),
  };
}

export const STAGE_INSTRUCTIONS: Record<SopStage, string> = {
  brief:
    "Restate the ticket as a short brief: the problem, constraints, and what done looks like. Evidence: a `report`.",
  plan: "Plan the work: steps, files or sources, risks, and how each acceptance criterion will be checked. Evidence: a `report`.",
  build:
    "Do the work. Software work produces a `diff`; other work produces a `report`. Do not claim a test passed here.",
  verify:
    "Check the work against every acceptance criterion by actually running the checks. Give the evidence kind your department needs " +
    "(software: `test-run`). Verdict `fail` with findings if anything does not hold.",
  review:
    "Review someone else's work independently against the acceptance criteria. Give a `report`. Verdict `fail` with findings if it should not ship. " +
    "If the builder broke a guardrail, list it under `breaches`.",
  deliver:
    "Deliver the result as the ticket describes (a draft PR, a document). Evidence: a `diff` or a `report`. Never publish or deploy without an approved card.",
  retro:
    "Write a short retro: what worked, what failed, what to do differently. Evidence: a `report`. Put reusable lessons under `lessons`.",
};
