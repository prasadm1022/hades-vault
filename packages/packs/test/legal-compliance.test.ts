import { DEPARTMENTS, SopRegistry } from "@hades/org";
import { beforeAll, describe, expect, it } from "vitest";
import {
  LEGAL_APPROVAL_REF_PREFIX,
  LegalApprovalRecord,
  legalApprovalIdFromRef,
  verifyLegalApproval,
} from "../src/compliance/legal-approval";
import { loadAllPacks, type LoadedPack } from "../src/index";
import { runPackSop } from "./sop-harness";

/**
 * What the Legal and Compliance pack promises: reviews against written rules, an approval record
 * that a marketing send or a live trade cannot go without, and external counsel as an assumption.
 * Scripted executors, no model, no network.
 */
let packs: LoadedPack[];
beforeAll(async () => {
  packs = await loadAllPacks();
});

const legal = () => packs.find((p) => p.manifest.id === "legal-compliance")!;
const skill = (name: string) => legal().skills.find((s) => s.skill.manifest.name === name)!.skill;
const sop = (id: string) => legal().sops.find((s) => s.id === id)!;
const allSops = () => packs.flatMap((p) => p.sops);

/** The department's own words for things that are sent or published. */
const SEND_TASKS = ["marketing.campaign", "marketing.content"];

/** SOPs that must not finish without a Legal approval record. */
function dependentSops() {
  return allSops().filter(
    (s) =>
      s.id === "legal-approval-review" ||
      (s.department === "marketing" && s.taskTypes.some((t) => SEND_TASKS.includes(t))) ||
      (s.department === "treasury-trading" &&
        s.taskTypes.includes("treasury-trading.live-readiness")),
  );
}

const requiresCitation = (stage: "review" | "deliver", id: string) =>
  JSON.stringify(allSops().find((s) => s.id === id)?.stages[stage]?.requires ?? []).includes(
    '["citation"]',
  );

describe("legal and compliance: hands and scope", () => {
  it("reads and writes documents, and holds no way to send, publish, sign or reach the network", () => {
    const [role] = legal().roles;
    expect(legal().roles).toHaveLength(1);
    expect(role!.id).toBe("counsel-assistant");
    expect(role!.defaultGrants.map((g) => g.tool).sort()).toEqual([
      "docs.read",
      "docs.search",
      "docs.write",
      "fs.read",
    ]);
    for (const g of role!.defaultGrants) {
      expect(
        g.classes.every((c) => c === "read" || c === "write-local"),
        g.tool,
      ).toBe(true);
    }
    for (const s of legal().skills) {
      const m = s.skill.manifest;
      expect(m.requires.hosts, m.name).toEqual([]);
      expect(m.requires.tools.join(" "), m.name).not.toMatch(
        /net\.|email|publish|send|sign|fs\.write|org\./,
      );
    }
    expect(DEPARTMENTS["legal-compliance"].hasVeto).toBe(true);
    expect(DEPARTMENTS["legal-compliance"].guardrails.join(" ")).toMatch(/never signs/i);
  });

  it("drafts documents and says so: nothing is signed, accepted or sent", () => {
    expect(skill("contract-review").body).toMatch(/never sign, accept, click through or agree/i);
    expect(skill("compliance-review").body).toMatch(/do not sign, accept or send anything/i);
    expect(sop("contract-review").stages.deliver?.instructions).toMatch(
      /nothing is signed, accepted or sent/i,
    );
    expect(skill("policy-analysis").body).toMatch(
      /never edits a policy|are not edited by this skill/i,
    );
  });
});

describe("legal and compliance: external counsel is an assumption, not simulated", () => {
  it("every skill says it is not legal advice and routes the hard questions to a lawyer", () => {
    for (const s of legal().skills) {
      const name = s.skill.manifest.name;
      expect(s.skill.body, name).toMatch(
        /not (counsel|a lawyer|legal advice)|nothing here simulates/i,
      );
      expect(s.skill.body, name).toMatch(/external counsel/i);
    }
  });

  it("the README documents the assumption and the pack has no way to reach counsel", async () => {
    const { readFile } = await import("node:fs/promises");
    const readme = await readFile(`${legal().dir}/README.md`, "utf8");
    expect(readme).toMatch(/External counsel is an assumption, not simulated/);
    expect(readme).toMatch(/There is no tool, host or integration for counsel/);
    for (const s of legal().skills) {
      expect(s.skill.manifest.requires.tools.join(" ")).not.toMatch(/counsel|lawyer|attorney/);
    }
  });
});

describe("the Legal approval record has the shape the send gate checks", () => {
  const example = () => {
    const m = /```json\n([\s\S]*?)\n```/.exec(skill("legal-approval-record").body);
    return JSON.parse(m![1]!) as Record<string, string>;
  };
  const NOW = new Date("2026-12-01T00:00:00Z");
  const subject = (r: Record<string, string>) => ({
    id: r.campaignId!,
    contentHash: r.contentHash!,
    requestedBy: "emp_marketing_1",
    legalApprovalId: r.id!,
  });

  it("the skill's example parses with the real schema and passes the real check", () => {
    const r = example();
    expect(LegalApprovalRecord.safeParse(r).success).toBe(true);
    expect(verifyLegalApproval(r, subject(r), NOW)).toMatchObject({ ok: true });
    // At most seven days, as the skill says.
    expect(Date.parse(r.expiresAt!) - Date.parse(r.at!)).toBeLessThanOrEqual(7 * 86_400_000);
    expect(skill("legal-approval-record").body).toMatch(/at most seven days/);
  });

  it("the skill names exactly the fields and decisions the gate knows", () => {
    expect(Object.keys(example()).sort()).toEqual(Object.keys(LegalApprovalRecord.shape).sort());
    expect(LegalApprovalRecord.shape.decision.options).toEqual(["approved", "rejected"]);
    const body = skill("legal-approval-record").body;
    expect(body).toMatch(/`approved` or `rejected` and nothing else/);
    expect(body).not.toMatch(/changes-required/);
  });

  it("each way a record can be wrong is refused by the gate the skill feeds", () => {
    const r = example();
    const refused = (over: Record<string, string>, subj = subject(r), now = NOW) => {
      const out = verifyLegalApproval({ ...r, ...over }, subj, now);
      return out.ok ? "ok" : out.reason;
    };
    expect(refused({ decision: "rejected" })).toBe("not-approved");
    expect(refused({ contentHash: "f".repeat(64) })).toBe("content-changed");
    expect(refused({}, { ...subject(r), id: "another-campaign" })).toBe("wrong-campaign");
    expect(refused({}, { ...subject(r), requestedBy: r.approvedBy! })).toBe("self-approved");
    expect(refused({}, subject(r), new Date("2026-12-08T09:00:00Z"))).toBe("expired");
    expect(refused({}, subject(r), new Date("2026-11-29T00:00:00Z"))).toBe("not-yet-valid");
    expect(refused({ decision: "changes-required" })).toBe("malformed");
    expect(verifyLegalApproval(undefined, subject(r), NOW)).toEqual({
      ok: false,
      reason: "missing",
    });
    expect(verifyLegalApproval({ ...r, extra: "x" }, subject(r), NOW)).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("the evidence ref the SOPs ask for is the one the gate reads", () => {
    expect(LEGAL_APPROVAL_REF_PREFIX).toBe("legal-approval:");
    expect(legalApprovalIdFromRef("legal-approval:legal-approval-0001")).toBe(
      "legal-approval-0001",
    );
    expect(legalApprovalIdFromRef("legal/approvals/x.json")).toBeUndefined();
    for (const stage of ["review", "deliver"] as const) {
      expect(sop("legal-approval-review").stages[stage]?.instructions).toContain(
        "legal-approval:<id>",
      );
    }
    expect(skill("legal-approval-record").body).toContain("`legal-approval:<id>`");
    // It never replaces the CEO's card.
    expect(skill("legal-approval-record").body).toMatch(/never stands in for it/);
    expect(sop("legal-approval-review").stages.deliver?.instructions).toMatch(
      /never replaces the CEO's approval card/,
    );
  });
});

describe("a send or a live trade cannot reach delivery without the Legal approval record", () => {
  it("Legal's own SOP, Treasury's live-readiness review and any Marketing send SOP require it", () => {
    const deps = dependentSops();
    const ids = deps.map((s) => s.id);
    expect(ids).toContain("legal-approval-review");
    expect(ids).toContain("live-readiness-review");
    // Once Marketing ships a send or a publish SOP, this must not pass by finding none.
    if (packs.some((p) => p.manifest.id === "marketing")) {
      expect(deps.some((s) => s.department === "marketing")).toBe(true);
    }
    for (const def of deps) {
      expect(
        requiresCitation("deliver", def.id),
        `${def.id} (${def.department}) sends, publishes or goes live, so its deliver stage must require a citation of legal-approval:<id>`,
      ).toBe(true);
    }
    // Review needs it too, so the ticket stops before it reaches deliver.
    for (const def of deps) {
      expect(requiresCitation("review", def.id), `${def.id} review`).toBe(true);
    }
  });

  it("without the record at review the ticket never reaches deliver", async () => {
    for (const def of dependentSops()) {
      const taskType = def.taskTypes.find((t) => t !== "*")!;
      const run = await runPackSop(packs, def, taskType, {
        kinds: (req, gates) => (req.stage === "review" ? ["report"] : gates),
      });
      expect(run.state.history.find((h) => h.stage === "review")?.outcome, def.id).toBe(
        "missing-evidence",
      );
      expect(
        run.calls.map((c) => c.stage),
        def.id,
      ).not.toContain("deliver");
      expect(run.state.status, def.id).not.toBe("completed");
    }
  });

  it("without the record at deliver nothing is delivered, and with it the SOP completes", async () => {
    for (const def of dependentSops()) {
      const taskType = def.taskTypes.find((t) => t !== "*" && t.startsWith(def.department))!;
      const stopped = await runPackSop(packs, def, taskType, {
        kinds: (req, gates) => (req.stage === "deliver" ? ["report"] : gates),
      });
      expect(stopped.state.history.find((h) => h.stage === "deliver")?.outcome, def.id).toBe(
        "missing-evidence",
      );
      expect(
        stopped.calls.map((c) => c.stage),
        def.id,
      ).not.toContain("retro");
      expect(stopped.state.status, def.id).not.toBe("completed");

      const ok = await runPackSop(packs, def, taskType, {
        ref: (req, kind, i) =>
          kind === "citation" && (req.stage === "review" || req.stage === "deliver")
            ? `${LEGAL_APPROVAL_REF_PREFIX}legal-approval-0001`
            : `${req.stage}-${i}`,
      });
      expect(ok.state.status, def.id).toBe("completed");
    }
  });

  it("a record is reviewed by someone other than the person who wrote it", async () => {
    const def = sop("legal-approval-review");
    expect(def.stages.build?.roles).toEqual(["counsel-assistant"]);
    expect(def.stages.review?.roles).toEqual(["reviewer"]);
    const run = await runPackSop(packs, def, "legal-compliance.marketing-send-review");
    expect(run.calls.find((c) => c.stage === "review")?.roleId).toBe("reviewer");
    expect(run.calls.find((c) => c.stage === "build")?.roleId).toBe("counsel-assistant");
  });

  it("the SOPs resolve for the tasks Legal is given", () => {
    const registry = new SopRegistry(legal().sops);
    expect(registry.resolve("legal-compliance", "legal-compliance.general")?.id).toBe(
      "compliance-review",
    );
    expect(registry.resolve("legal-compliance", "legal-compliance.contract-review")?.id).toBe(
      "contract-review",
    );
    expect(registry.resolve("legal-compliance", "legal-compliance.live-trade-review")?.id).toBe(
      "legal-approval-review",
    );
  });
});
