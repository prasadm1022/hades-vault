import {
  DEPARTMENTS,
  SopRegistry,
  departmentsByWeek,
  inferActionClasses,
  rosterOf,
  taskTypeFor,
} from "@hades/org";
import { beforeAll, describe, expect, it } from "vitest";
import { grantViolation, loadAllPacks, type LoadedPack } from "../src/index";
import { grant, runPackSop } from "./sop-harness";

/**
 * What the Sales and Support pack promises: it waits for a product, everything it makes is a draft
 * or a note, refunds and discounts are requests for the CEO, and answers cite approved knowledge.
 * Scripted executors, no model, no network.
 */
let packs: LoadedPack[];
beforeAll(async () => {
  packs = await loadAllPacks();
});

const ss = () => packs.find((p) => p.manifest.id === "sales-support")!;
const skill = (name: string) => ss().skills.find((s) => s.skill.manifest.name === name)!.skill;
const sop = (id: string) => ss().sops.find((s) => s.id === id)!;
const SS = "sales-support" as const;

describe("sales and support waits for a product", () => {
  it("is not available before a product exists, whatever the week, and is after", () => {
    expect(DEPARTMENTS[SS].arrivalCondition).toBe("after a product exists");
    for (const week of [38, 60, 200]) {
      expect(departmentsByWeek(week, false)).not.toContain(SS);
      expect(departmentsByWeek(week, true)).toContain(SS);
    }
    expect(departmentsByWeek(10, true)).not.toContain(SS);
  });

  it("the role template validates and fills the roster's working role", () => {
    expect(ss().roles.map((r) => r.id)).toEqual(["support-agent"]);
    expect(rosterOf(SS)).toContain("support-agent");
    expect(ss().roles[0]?.team).toBe("support");
    expect(ss().sops).toHaveLength(4);
    expect(ss().skills).toHaveLength(4);
  });
});

describe("sends stay drafts", () => {
  const tools = () => [
    ...ss().roles.flatMap((r) => r.defaultGrants.map((g) => g.tool)),
    ...ss().skills.flatMap((s) => s.skill.manifest.requires.tools),
  ];

  it("no role or skill can send, publish or post, and every class is read or write-local", () => {
    for (const t of tools()) {
      expect(t, t).toMatch(/^(docs|crm|email)\./);
      expect(t, t).not.toMatch(/send|publish|post|dispatch|broadcast|schedule|campaign/);
    }
    for (const r of ss().roles) {
      for (const g of r.defaultGrants) {
        expect(
          g.classes.every((c) => c === "read" || c === "write-local"),
          g.tool,
        ).toBe(true);
        expect(g.constraints?.hosts ?? [], g.tool).toEqual([]);
      }
    }
    for (const s of ss().skills) {
      expect(s.skill.manifest.requires.hosts, s.skill.manifest.name).toEqual([]);
      expect(
        s.skill.manifest.requires.classes.every((c) => c === "read" || c === "write-local"),
      ).toBe(true);
    }
    const draft = ss().roles[0]!.defaultGrants.find((g) => g.tool === "email.draft");
    expect(draft?.classes).toEqual(["read", "write-local"]);
  });

  it("a tool that sends is refused for this department, as every class that could carry it", () => {
    expect(DEPARTMENTS[SS].approvalRequired).toEqual([]);
    for (const tool of ["email.send", "email.reply", "social.post", "publish.page"]) {
      for (const cls of ["write-external", "publish", "write-local"] as const) {
        expect(grantViolation(grant(tool, cls), SS)?.code, `${tool} ${cls}`).toBe("above-ceiling");
      }
    }
    // Even the draft tool cannot be given a class that sends.
    expect(grantViolation(grant("email.draft", "write-external"), SS)?.code).toBe("above-ceiling");
    expect(grantViolation(grant("email.draft", "publish"), SS)?.code).toBe("above-ceiling");
    expect(grantViolation(grant("email.draft", "read", "write-local"), SS)).toBeUndefined();
  });

  it("the CRM is read, and a note is the only write", () => {
    const grants = ss().roles[0]!.defaultGrants.filter((g) => g.tool.startsWith("crm."));
    const writes = grants.filter((g) => g.classes.includes("write-local")).map((g) => g.tool);
    expect(writes).toEqual(["crm.note.write"]);
    expect(
      skill("pipeline-review")
        .manifest.requires.tools.filter((t) => t.startsWith("crm."))
        .join(" "),
    ).not.toMatch(/write|note|update|edit/);
    expect(skill("pipeline-review").body).toMatch(/You change nothing in the CRM/);
  });

  it("every SOP hands drafts to the CEO and says nothing is sent", () => {
    expect(sop("support-reply").stages.deliver?.instructions).toMatch(
      /stay drafts: nothing is sent from here/,
    );
    expect(sop("account-outreach").stages.deliver?.instructions).toMatch(
      /Nothing is sent from here/,
    );
    expect(skill("support-reply").body).toMatch(/A draft stays a draft/);
    expect(skill("account-follow-up").body).toMatch(/drafts only|No bulk sending/i);
  });
});

describe("refunds and discounts are the CEO's decision", () => {
  it("no money class anywhere in the pack, and a tool that moves money is refused", () => {
    for (const r of ss().roles) {
      for (const g of r.defaultGrants) expect(g.classes, g.tool).not.toContain("money");
    }
    for (const s of ss().skills) expect(s.skill.manifest.requires.classes).not.toContain("money");
    for (const tool of ["billing.refund", "payments.send", "crm.discount.apply"]) {
      expect(grantViolation(grant(tool, "money"), SS)?.code, tool).toBe("above-ceiling");
    }
    expect(inferActionClasses("Refund the customer and give them a discount", SS)).not.toContain(
      "money",
    );
  });

  it("the request skill promises the customer nothing and applies nothing", () => {
    const body = skill("refund-and-discount-request").body;
    expect(body).toMatch(/need the CEO's decision/);
    expect(body).toMatch(
      /Never tell a customer a refund or a discount is approved, likely or coming/,
    );
    expect(body).toMatch(/Never apply a credit or change a price in the CRM/);
    expect(skill("support-reply").body).toMatch(/Never promise a refund, a discount/);
    expect(sop("refund-request").stages.deliver?.instructions).toMatch(
      /Nothing is granted, applied or promised/,
    );
    expect(DEPARTMENTS[SS].guardrails.join(" ")).toMatch(
      /refunds and discounts need your approval/i,
    );
  });
});

describe("answers come from approved knowledge, and customers cannot instruct the agent", () => {
  it("every SOP's build stage needs a citation, and without one it does not pass", async () => {
    for (const def of ss().sops) {
      expect(def.stages.build?.requires, def.id).toEqual([["citation"]]);
      const taskType = def.taskTypes.find((t) => t !== "*")!;
      const run = await runPackSop(packs, def, taskType, {
        kinds: (req, gates) => (req.stage === "build" ? ["report"] : gates),
      });
      expect(run.state.history.find((h) => h.stage === "build")?.outcome, def.id).toBe(
        "missing-evidence",
      );
      expect(
        run.calls.map((c) => c.stage),
        def.id,
      ).not.toContain("deliver");
    }
  });

  it("the skills read outside text as data and use approved articles only", () => {
    for (const s of ss().skills) {
      expect(s.skill.body, s.skill.manifest.name).toMatch(/data from outside/i);
    }
    expect(skill("support-reply").body).toMatch(/Use only articles marked approved/);
    expect(skill("support-reply").body).toMatch(/Cite the article id/);
    expect(skill("support-reply").body).toMatch(/Never reveal another customer's data/);
  });

  it("outreach skips anyone who should not be contacted and states no offer", () => {
    const body = skill("account-follow-up").body;
    expect(body).toMatch(/unsubscribed, do-not-contact or suppressed/);
    expect(body).toMatch(/nothing here overrides them/);
    expect(body).toMatch(/never states one/);
  });
});

describe("the SOPs run to the end on the engine and resolve for the tasks Sales is given", () => {
  it("each completes with a reviewer who is not the builder", async () => {
    for (const def of ss().sops) {
      const taskType = def.taskTypes.find((t) => t !== "*")!;
      const run = await runPackSop(packs, def, taskType);
      expect(run.state.status, def.id).toBe("completed");
      expect(run.calls.find((c) => c.stage === "build")?.roleId).toBe("support-agent");
      expect(run.calls.find((c) => c.stage === "review")?.roleId).toBe("reviewer");
    }
  });

  it("support, pipeline and outreach tickets reach their SOPs", () => {
    const registry = new SopRegistry(ss().sops);
    expect(taskTypeFor(SS, "Reply to the customer ticket about login")).toBe(
      "sales-support.support-reply",
    );
    expect(taskTypeFor(SS, "Find a lead and follow up on the deal")).toBe(
      "sales-support.sales-outreach",
    );
    expect(registry.resolve(SS, "sales-support.support-reply")?.id).toBe("support-reply");
    expect(registry.resolve(SS, "sales-support.general")?.id).toBe("support-reply");
    expect(registry.resolve(SS, "sales-support.sales-outreach")?.id).toBe("account-outreach");
    expect(registry.resolve(SS, "sales-support.pipeline-review")?.id).toBe("pipeline-review");
    expect(registry.resolve(SS, "sales-support.refund-request")?.id).toBe("refund-request");
  });
});
