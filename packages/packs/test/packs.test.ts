import { canonicalJson, isReserved, type Grant } from "@hades/schemas";
import {
  BUILTIN_ROLES,
  DEPARTMENTS,
  MAX_FAILED_REVIEWS,
  RoleRegistry,
  SOP_STAGES,
  SopRegistry,
  canAdvance,
  intersectGrants,
  rosterOf,
  stageGates,
} from "@hades/org";
import { ScanPolicy } from "@hades/skills";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import {
  forbiddenToolWord,
  grantViolation,
  loadAllPacks,
  producibleKinds,
  SCANNER_TOOLS,
  sopProblems,
  type LoadedPack,
} from "../src/index";

/**
 * Reserved classes may appear in a role template only for these tools. Every use still needs a
 * human-approved card and a receipt; the list says where a template may ask for the ability at all.
 */
const RESERVED_ALLOWED: Record<string, readonly string[]> = {
  ops: ["infra.apply", "infra.deploy"],
  // Marketing's only reserved class is `publish`: each call still stops for a card (marketing-pack.test.ts).
  marketing: ["publish.social.post", "publish.blog.post", "publish.email.send"],
};

let packs: LoadedPack[];
beforeAll(async () => {
  packs = await loadAllPacks();
});

const allRoles = () => packs.flatMap((p) => p.roles.map((role) => ({ pack: p, role })));
const allSkills = () => packs.flatMap((p) => p.skills.map((s) => ({ pack: p, ...s })));
const allSops = () => packs.flatMap((p) => p.sops.map((sop) => ({ pack: p, sop })));
const toolsOf = (grants: readonly Grant[]) => grants.map((g) => g.tool);
const pack = (id: string) => packs.find((p) => p.manifest.id === id);

describe("shipped packs: loading", () => {
  it("loads, and each manifest names exactly what is on disk", () => {
    expect(packs.length).toBeGreaterThan(0);
    for (const p of packs) {
      expect(p.manifest.license).toBe("MIT");
      expect(p.roles.map((r) => r.id)).toEqual(p.manifest.roles);
      expect(p.sops.map((s) => s.id)).toEqual(p.manifest.sops);
      expect(p.skills.map((s) => s.skill.manifest.name)).toEqual(p.manifest.skills);
    }
  });
});

describe("shipped packs: skills", () => {
  it("pass the validator and the scanner with no finding at all", () => {
    const policy = new ScanPolicy();
    for (const s of allSkills()) {
      const name = s.skill.manifest.name;
      expect(s.findings, `${name} findings`).toEqual([]);
      for (const level of ["quarantine", "personal", "team", "department", "company"] as const) {
        expect(policy.decide(s.findings, level).decision, `${name} at ${level}`).toBe("allow");
      }
    }
  });

  it("each declares a permissive license, a narrow request and a description that says when to use it", () => {
    for (const { skill, pack: p } of allSkills()) {
      const m = skill.manifest;
      expect(m.license, m.name).toBe("MIT");
      expect(m.description, m.name).toMatch(/\bUse (when|for)\b/);
      expect(m.taskTypes.length, m.name).toBeGreaterThan(0);
      expect(skill.body.length, m.name).toBeGreaterThan(400);
      // No scripts or binaries: a skill here is instructions, so there is nothing to execute.
      expect(
        skill.files.map((f) => f.path).filter((f) => f !== "SKILL.md" && !f.endsWith(".md")),
        m.name,
      ).toEqual([]);
      // A skill that reaches the network says where; the loader checks net.fetch, this adds GitHub.
      const network = m.requires.tools.some((t) => t === "net.fetch" || t.startsWith("github."));
      if (network) expect(m.requires.hosts.length, `${m.name} hosts`).toBeGreaterThan(0);
      for (const t of m.requires.tools)
        expect(forbiddenToolWord(t), `${m.name} ${t}`).toBeUndefined();
      expect(m.requires.classes.filter(isReserved), m.name).toEqual(
        RESERVED_ALLOWED[p.manifest.department] ? m.requires.classes.filter(isReserved) : [],
      );
    }
  });

  it("every skill can be reached, and every default skill exists", () => {
    for (const p of packs) {
      const used = new Set(p.roles.flatMap((r) => r.defaultSkills));
      // A skill with no role is still routed by the task types its pack's SOPs claim.
      const claimed = new Set(p.sops.flatMap((s) => s.taskTypes));
      for (const s of p.skills) {
        const reached =
          used.has(s.skill.manifest.name) || s.skill.manifest.taskTypes.some((t) => claimed.has(t));
        expect(reached, s.skill.manifest.name).toBe(true);
      }
      for (const u of used) expect(p.manifest.skills).toContain(u);
    }
  });

  it("skill names, role ids and SOP ids are unique across all packs", () => {
    const names = allSkills().map((s) => s.skill.manifest.name);
    const roles = allRoles().map((r) => r.role.id);
    const sops = allSops().map((s) => s.sop.id);
    for (const list of [names, roles, sops]) expect(new Set(list).size).toBe(list.length);
  });
});

describe("shipped packs: roles stay inside the department ceiling", () => {
  it("every grant of every role is allowed by its department", () => {
    for (const { role } of allRoles()) {
      for (const g of role.defaultGrants) {
        expect(grantViolation(g, role.department), `${role.id} ${g.tool}`).toBeUndefined();
      }
    }
  });

  it("HR's intersection with the ceiling changes none of a role's grants", () => {
    const canon = (g: Grant) => canonicalJson(intersectGrants([g], [g])[0] ?? null);
    for (const { role } of allRoles()) {
      const effective = new Set(
        intersectGrants(role.defaultGrants, DEPARTMENTS[role.department].ceiling).map((g) =>
          canonicalJson(g),
        ),
      );
      for (const g of role.defaultGrants) {
        expect(effective.has(canon(g)), `${role.id} ${g.tool} is cut at hire`).toBe(true);
      }
    }
  });

  it("widening any grant by one class the ceiling lacks is always caught", () => {
    const grants = allRoles().flatMap(({ role }) =>
      role.defaultGrants.map((grant) => ({ role, grant })),
    );
    const classes = [
      "write-external",
      "money",
      "trading",
      "credential",
      "cloud-resource",
      "publish",
      "irreversible",
      "write-local",
    ] as const;
    fc.assert(
      fc.property(
        fc.constantFrom(...grants),
        fc.constantFrom(...classes),
        ({ role, grant }, cls) => {
          const ceiling = DEPARTMENTS[role.department].ceiling;
          const allowed = ceiling.some(
            (c) =>
              c.classes.includes(cls) &&
              (c.tool === grant.tool ||
                (c.tool.endsWith(".*") && grant.tool.startsWith(c.tool.slice(0, -1)))),
          );
          const widened = { ...grant, classes: [...new Set([...grant.classes, cls])] };
          const v = grantViolation(widened, role.department);
          // A class the ceiling gives this tool is not a widening; any other one must be refused.
          return allowed ? true : v !== undefined;
        },
      ),
      { numRuns: 300 },
    );
  });

  it("a role grant is never the catch-all, and never a tool that decides for the user", () => {
    for (const { role } of allRoles()) {
      for (const t of toolsOf(role.defaultGrants)) {
        expect(t).not.toBe("*");
        expect(forbiddenToolWord(t), `${role.id} ${t}`).toBeUndefined();
      }
    }
  });

  it("reserved classes appear only on the tools the guardrails name", () => {
    for (const { role } of allRoles()) {
      for (const g of role.defaultGrants.filter((x) => x.classes.some(isReserved))) {
        expect(RESERVED_ALLOWED[role.department] ?? [], `${role.id} ${g.tool}`).toContain(g.tool);
        for (const c of g.classes.filter(isReserved)) {
          expect(DEPARTMENTS[role.department].approvalRequired).toContain(c);
        }
      }
    }
  });

  it("every role can be hired where its pack says, and the packs cover each roster", () => {
    const registry = new RoleRegistry();
    for (const { role, pack: p } of allRoles()) {
      registry.register(role, p.manifest.genericRoles.includes(role.id) ? { generic: true } : {});
      expect(rosterOf(role.department), `${role.id} is in the roster`).toContain(role.id);
      expect(registry.hireableInto(role.id, role.department), role.id).toBe(true);
    }
    const defined = new Set([
      ...BUILTIN_ROLES.map((b) => b.template.id),
      ...allRoles().map((r) => r.role.id),
    ]);
    for (const p of packs) {
      for (const r of rosterOf(p.manifest.department)) expect(defined.has(r), r).toBe(true);
    }
  });
});

describe("shipped packs: SOPs are data the engine can run", () => {
  it("register without a task-type clash and keep to three fix rounds", () => {
    const registry = new SopRegistry(allSops().map((s) => s.sop));
    expect(registry.list().length).toBe(allSops().length);
    for (const { sop } of allSops()) expect(sop.maxFixRounds).toBeLessThanOrEqual(3);
  });

  it("each stage's required evidence can be produced, and an empty stage cannot advance", () => {
    for (const { sop } of allSops()) {
      expect(sopProblems(sop), sop.id).toEqual([]);
      const ceiling = DEPARTMENTS[sop.department].ceiling;
      const kinds = producibleKinds(ceiling);
      for (const stage of SOP_STAGES) {
        const extra = sop.stages[stage]?.requires ?? [];
        const gates = stageGates(stage, sop.department, extra);
        const evidence = gates.map((anyOf) => ({
          kind: anyOf.find((k) => kinds.has(k)) ?? anyOf[0]!,
        }));
        expect(canAdvance(stage, sop.department, evidence, extra), `${sop.id} ${stage}`).toBe(true);
        expect(canAdvance(stage, sop.department, [], extra), `${sop.id} ${stage} empty`).toBe(
          false,
        );
      }
    }
  });

  it("never prefers the same role to build and to review", () => {
    for (const { sop } of allSops()) {
      const build = sop.stages.build?.roles ?? [];
      const review = sop.stages.review?.roles ?? [];
      expect(
        build.filter((r) => review.includes(r)),
        sop.id,
      ).toEqual([]);
    }
  });

  it("resolves for the task types it claims", () => {
    const registry = new SopRegistry(allSops().map((s) => s.sop));
    for (const { sop } of allSops()) {
      for (const t of sop.taskTypes.filter((x) => x !== "*")) {
        expect(registry.resolve(sop.department, t)?.id, t).toBe(sop.id);
      }
    }
  });
});

describe("software development guardrails", () => {
  const sw = () => pack("software-development")!;

  it("only the implementer can open a draft pull request, and nobody can merge, push or deploy", () => {
    const holders = sw()
      .roles.filter((r) => r.defaultGrants.some((g) => g.tool === "github.pr.draft"))
      .map((r) => r.id);
    expect(holders).toEqual(["implementer"]);
    for (const r of sw().roles) {
      for (const g of r.defaultGrants) {
        expect(g.tool).not.toMatch(/merge|push|publish|release|deploy/);
        if (g.tool !== "github.pr.draft") expect(g.classes).not.toContain("write-external");
        expect(g.classes.filter(isReserved)).toEqual([]);
      }
    }
    for (const s of sw().skills) {
      expect(s.skill.manifest.requires.tools.join(" ")).not.toMatch(
        /merge|push|publish|release|deploy/,
      );
    }
  });

  it("the pipelines say draft only, and every code change is reviewed by someone else", () => {
    const sop = sw().sops.find((s) => s.id === "issue-to-draft-pr")!;
    expect(sop.taskTypes).toEqual(["*"]);
    expect(sop.stages.deliver?.instructions).toMatch(/draft/i);
    expect(sop.stages.deliver?.instructions).toMatch(/never mark it ready, never merge/i);
    expect(sop.stages.review?.roles).toEqual(["reviewer"]);
    expect(
      sw()
        .sops.map((s) => s.id)
        .sort(),
    ).toEqual(["issue-to-draft-pr", "nightly-smoke-test", "pr-review-assistant"]);
    // The review assistant drafts for a person; it has no way to post.
    expect(
      sw().sops.find((s) => s.id === "pr-review-assistant")?.stages.deliver?.instructions,
    ).toMatch(/do not post/i);
  });
});

describe("research and development guardrails", () => {
  const rd = () => pack("research-development")!;

  it("no role or skill can run code, touch git or reach anything but the vault's fetch tool", () => {
    for (const r of rd().roles) {
      for (const g of r.defaultGrants) {
        expect(g.tool, r.id).toMatch(/^(net\.fetch|fs\.|docs\.)/);
        if (g.tool === "net.fetch") expect(g.classes).toEqual(["read"]);
        expect(g.classes.filter(isReserved)).toEqual([]);
      }
    }
    for (const s of rd().skills) {
      for (const t of s.skill.manifest.requires.tools) {
        expect(t, s.skill.manifest.name).toMatch(/^(net\.fetch|fs\.|docs\.)/);
      }
    }
  });

  it("the citation checker only reads", () => {
    const checker = rd().roles.find((r) => r.id === "citation-checker")!;
    expect(checker.defaultGrants.flatMap((g) => g.classes)).toEqual(
      checker.defaultGrants.map(() => "read"),
    );
    const skill = rd().skills.find((s) => s.skill.manifest.name === "citation-verification")!;
    expect(skill.skill.manifest.requires.classes).toEqual(["read"]);
    expect(skill.skill.manifest.requires.hosts).toEqual([]);
  });

  it("experiments are written here and run only in the sandbox", () => {
    const sop = rd().sops.find((s) => s.id === "experiment-protocol")!;
    expect(sop.taskTypes).toEqual(["research-development.prototype"]);
    expect(sop.stages.build?.instructions).toMatch(/do not run anything/i);
    expect(sop.stages.plan?.instructions).toMatch(/sandbox/i);
    // A protocol without a sandbox run log cannot pass verify.
    expect(sop.stages.verify?.requires).toEqual([["log"]]);
    const skill = rd().skills.find((s) => s.skill.manifest.name === "experiment-protocol")!;
    expect(skill.skill.body).toMatch(/every execution happens in the sandbox/i);
    expect(skill.skill.body).toMatch(/never run it/i);
  });

  it("every dossier is checked by someone who did not write it, on citations", () => {
    const sop = rd().sops.find((s) => s.id === "company-dossier")!;
    expect(sop.stages.build?.roles).toEqual(["researcher"]);
    expect(sop.stages.verify?.roles).toEqual(["citation-checker"]);
    expect(sop.stages.verify?.requires).toEqual([["citation"]]);
    expect(sop.stages.deliver?.instructions).toMatch(/untrusted/i);
    for (const s of rd().skills.filter((x) =>
      x.skill.manifest.requires.tools.includes("net.fetch"),
    )) {
      expect(s.skill.body, s.skill.manifest.name).toMatch(/untrusted/i);
    }
  });
});

describe("executive office guardrails", () => {
  const ex = () => pack("executive")!;

  it("nothing in the pack can approve for the CEO", () => {
    for (const r of ex().roles) {
      for (const g of r.defaultGrants) {
        expect(g.tool, r.id).toMatch(/^(docs\.|org\.|fs\.read$)/);
        expect(["*", "org.*"]).not.toContain(g.tool);
        expect(g.classes.filter(isReserved), r.id).toEqual([]);
        if (g.classes.includes("write-local")) {
          expect(["docs.*", "org.proposal.write"], `${r.id} ${g.tool}`).toContain(g.tool);
        }
      }
    }
    for (const s of ex().skills) {
      expect(s.skill.body, s.skill.manifest.name).toMatch(/cannot approve/i);
      expect(s.skill.manifest.requires.classes.filter(isReserved)).toEqual([]);
    }
  });

  it("a charter is handed to the CEO to confirm, never confirmed by the team", () => {
    const sop = ex().sops.find((s) => s.id === "goal-intake")!;
    expect(sop.stages.deliver?.instructions).toMatch(/cannot confirm/i);
    expect(sop.stages.brief?.instructions).toMatch(/draft/i);
    expect(ex().manifest.genericRoles).toEqual(["project-manager"]);
  });
});

describe("HR guardrails", () => {
  const hr = () => pack("hr")!;

  it("HR reads records and writes proposals, and nothing else", () => {
    for (const r of hr().roles) {
      for (const g of r.defaultGrants) {
        expect(g.tool, r.id).toMatch(/^(org\.[a-z]+\.(read|write)|fs\.read)$/);
        if (g.classes.includes("write-local")) expect(g.tool).toBe("org.proposal.write");
        expect(g.tool).not.toMatch(/hire|retire|grant|widen|hands|approve|sign/);
      }
    }
    for (const s of hr().skills) {
      expect(s.skill.manifest.requires.tools.join(" ")).not.toMatch(
        /hire|retire|grant|widen|hands|approve/,
      );
      expect(s.skill.body, s.skill.manifest.name).toMatch(/cannot[^.]*\b(tools|hire|retire)\b/i);
    }
  });

  it("the retirement rule in the skill is the rule the org applies", () => {
    const skill = hr().skills.find((s) => s.skill.manifest.name === "performance-review")!;
    const n = /(\d+) failed reviews/.exec(skill.skill.body)?.[1];
    expect(Number(n)).toBe(MAX_FAILED_REVIEWS);
    expect(skill.skill.body).toMatch(/guardrail breach/i);
    expect(skill.skill.body).toMatch(/cannot waive the rule/i);
    const sop = hr().sops.find((s) => s.id === "performance-review-cycle")!;
    expect(sop.stages.deliver?.instructions).toMatch(/retire no one/i);
    expect(sop.maxFixRounds).toBeLessThanOrEqual(3);
  });

  it("a staffing proposal names templates, never tools", () => {
    const skill = hr().skills.find((s) => s.skill.manifest.name === "staffing-proposal")!;
    expect(skill.skill.body).toMatch(/never name a tool|names a tool/i);
    const sop = hr().sops.find((s) => s.id === "staffing-request")!;
    expect(sop.stages.build?.instructions).toMatch(/never propose a grant/i);
    expect(sop.stages.deliver?.instructions).toMatch(/cannot hire/i);
  });
});

describe("operations guardrails", () => {
  const ops = () => pack("ops")!;

  it("cloud changes and deploys are the only reserved actions, and only on named tools", () => {
    const reserved = ops().roles.flatMap((r) =>
      r.defaultGrants
        .filter((g) => g.classes.some(isReserved))
        .map((g) => `${g.tool}:${g.classes}`),
    );
    expect(reserved.sort()).toEqual(["infra.apply:cloud-resource", "infra.deploy:cloud-resource"]);
    for (const r of ops().roles) {
      for (const g of r.defaultGrants.filter((x) =>
        /^infra\.(status|logs|cost|plan)$/.test(x.tool),
      )) {
        expect(g.classes).toEqual(["read"]);
      }
    }
  });

  it("only the release and incident skills may ask for a cloud change, and both wait for a card", () => {
    const asking = ops()
      .skills.filter((s) => s.skill.manifest.requires.classes.includes("cloud-resource"))
      .map((s) => s.skill.manifest.name)
      .sort();
    expect(asking).toEqual(["incident-triage", "release-checklist"]);
    for (const s of ops().skills) {
      const m = s.skill.manifest;
      if (!asking.includes(m.name)) {
        expect(m.requires.tools.join(" "), m.name).not.toMatch(/infra\.(apply|deploy)/);
        expect(s.skill.body, m.name).toMatch(/change|read/i);
      } else {
        expect(s.skill.body, m.name).toMatch(/\bcard\b/i);
        expect(s.skill.body, m.name).toMatch(/exact arguments/i);
      }
    }
    const sweep = ops().skills.find((s) => s.skill.manifest.name === "cloud-hygiene-sweep")!;
    expect(sweep.skill.body).toMatch(/deletes nothing and changes nothing/i);
  });

  it("the change SOP stops for cards and the review looks for actions that skipped one", () => {
    const sop = ops().sops.find((s) => s.id === "ops-change")!;
    expect(sop.stages.plan?.instructions).toMatch(/reserved action/i);
    expect(sop.stages.review?.instructions).toMatch(/without an approved card/i);
    expect(sop.stages.verify?.requires).toEqual([["test-run"]]);
    // Nothing in a pack can make an approval a gate, because an agent cannot produce one.
    for (const { sop: s } of allSops()) {
      expect(JSON.stringify(s.stages)).not.toMatch(/"approval"/);
    }
  });
});

describe("security guardrails", () => {
  const sec = () => pack("security")!;

  it("the engineer holds passive scanners and report tools, and no active scan or code execution", () => {
    const [role] = sec().roles;
    const tools = role!.defaultGrants.map((g) => g.tool).sort();
    expect(tools).toEqual([
      "fs.read",
      "scan.gitleaks",
      "scan.report",
      "scan.semgrep",
      "scan.trivy",
      "scan.zap-baseline",
    ]);
    for (const g of role!.defaultGrants) expect(g.classes.filter(isReserved)).toEqual([]);
    for (const t of SCANNER_TOOLS.filter((x) => x.mode === "passive"))
      expect(tools).toContain(t.spec.name);
    for (const s of sec().skills) {
      expect(s.skill.manifest.requires.tools, s.skill.manifest.name).not.toContain(
        "scan.zap-active",
      );
      expect(s.skill.manifest.requires.tools.join(" ")).not.toMatch(/exec\./);
    }
  });

  it("skills treat active scans as reserved, and the gate cannot be waived by the team", () => {
    const web = sec().skills.find((s) => s.skill.manifest.name === "web-baseline-scan")!;
    expect(web.skill.body).toMatch(/reserved action/i);
    expect(web.skill.manifest.requires.hosts).toEqual([]);
    const gate = sec().skills.find((s) => s.skill.manifest.name === "release-security-review")!;
    expect(gate.skill.body).toMatch(/only the CEO can override/i);
    expect(gate.skill.body).toMatch(/cannot waive a finding/i);
    for (const id of ["security-review", "vulnerability-scan", "web-baseline-scan"]) {
      const sop = sec().sops.find((s) => s.id === id)!;
      expect(sop.stages.verify?.requires, id).toEqual([["scan"]]);
    }
    expect(DEPARTMENTS.security.hasVeto).toBe(true);
  });
});

describe("maintenance pipelines", () => {
  const m = () => pack("maintenance")!;

  it("are SOP data for the software-development department, with their own task types", () => {
    expect(m().manifest.department).toBe("software-development");
    expect(m().roles).toEqual([]);
    expect(
      m()
        .sops.map((s) => s.taskTypes[0])
        .sort(),
    ).toEqual([
      "software-development.backlog-triage",
      "software-development.dependency-update",
      "software-development.security-fix",
    ]);
  });

  it("produce draft pull requests only, and the triage opens none", () => {
    for (const sop of m().sops) {
      const deliver = sop.stages.deliver?.instructions ?? "";
      const skill = m().skills.find((s) => s.skill.manifest.name === sop.id)!;
      const opensPr = skill.skill.manifest.requires.tools.includes("github.pr.draft");
      if (opensPr) {
        expect(deliver, sop.id).toMatch(/draft pull request tool/i);
        expect(deliver, sop.id).toMatch(/never mark one ready, merge or deploy/i);
        expect(skill.skill.body, sop.id).toMatch(/draft/i);
        expect(sop.stages.build?.instructions, sop.id).toMatch(/never touch the default branch/i);
      } else {
        expect(deliver, sop.id).toMatch(/opens no pull request/i);
        expect(skill.skill.manifest.requires.classes).not.toContain("write-external");
      }
      for (const t of skill.skill.manifest.requires.tools) {
        expect(t).not.toMatch(/merge|push|publish|release|deploy|comment|label/);
      }
    }
  });

  it("the security fix never hides a finding or copies a secret", () => {
    const skill = m().skills.find((s) => s.skill.manifest.name === "security-fix")!;
    expect(skill.skill.body).toMatch(/do not silence the finding/i);
    expect(skill.skill.body).toMatch(/never copy it into a fix/i);
    expect(m().sops.find((s) => s.id === "security-fix")?.stages.review?.instructions).toMatch(
      /ignore entries, disabled rules or secrets/i,
    );
  });
});

describe("QA and audit guardrails", () => {
  const AUDIT_TOOLS = ["audit.eval-rerun", "audit.ledger", "audit.report", "audit.run"];

  it("no role or skill anywhere has an audit tool beyond the four, so none can edit a check", () => {
    const tools = [
      ...allRoles().flatMap(({ role }) => toolsOf(role.defaultGrants)),
      ...allSkills().flatMap((s) => s.skill.manifest.requires.tools),
    ].filter((t) => t.startsWith("audit."));
    expect(tools.length).toBeGreaterThan(0);
    for (const t of tools) {
      expect(AUDIT_TOOLS, t).toContain(t);
      expect(t).not.toMatch(
        /edit|config|define|disable|skip|waive|override|register|remove|delete/,
      );
    }
  });

  it("the auditor reads, runs the fixed checks and writes reports, nothing else", () => {
    const auditor = pack("qa-audit")!.roles.find((r) => r.id === "auditor")!;
    expect(toolsOf(auditor.defaultGrants).sort()).toEqual([
      "audit.eval-rerun",
      "audit.ledger",
      "audit.report",
      "audit.run",
      "fs.read",
    ]);
    for (const g of auditor.defaultGrants.filter((x) => x.classes.includes("write-local"))) {
      expect(["audit.report", "audit.eval-rerun"]).toContain(g.tool);
    }
    expect(DEPARTMENTS["qa-audit"].hasVeto).toBe(true);
  });

  it("the skills name the four checks and say a failing check fails the audit", () => {
    const skill = pack("qa-audit")!.skills.find((s) => s.skill.manifest.name === "audit-run")!;
    for (const word of [/hash chain/i, /receipt/i, /budget envelope/i, /ledger balances/i]) {
      expect(skill.skill.body).toMatch(word);
    }
    expect(skill.skill.body).toMatch(/no way to change, skip or add a check/i);
    expect(skill.skill.body).toMatch(/failing check is a failing audit/i);
    const sop = pack("qa-audit")!.sops.find((s) => s.id === "internal-audit")!;
    expect(sop.stages.deliver?.instructions).toMatch(/blocks a release/i);
    expect(sop.stages.verify?.instructions).toMatch(/deterministic/i);
  });
});

describe("data and analytics guardrails", () => {
  const data = () => pack("data")!;

  it("the role and both skills can only read", () => {
    for (const r of data().roles) {
      for (const g of r.defaultGrants) {
        expect(g.classes, `${r.id} ${g.tool}`).toEqual(["read"]);
        expect(g.tool).toMatch(/^(fs\.(read|list|search)|data\.(query|profile|schema))$/);
      }
    }
    for (const s of data().skills) {
      const m = s.skill.manifest;
      expect(m.requires.classes, m.name).toEqual(["read"]);
      expect(m.requires.hosts, m.name).toEqual([]);
      expect(m.requires.tools.join(" "), m.name).not.toMatch(/write|edit|delete|net\./);
    }
  });

  it("reports hold aggregates only: no rows, no identifiers, no small groups", () => {
    for (const s of data().skills) {
      expect(s.skill.body, s.skill.manifest.name).toMatch(/fewer than 5/i);
      expect(s.skill.body, s.skill.manifest.name).toMatch(/Privacy rules/);
    }
    const analytics = data().skills.find((s) => s.skill.manifest.name === "analytics-report")!;
    expect(analytics.skill.body).toMatch(/never pull or print row-level records/i);
    expect(
      data().sops.find((s) => s.id === "analytics-report")?.stages.build?.instructions,
    ).toMatch(/no row-level records/i);
  });
});
