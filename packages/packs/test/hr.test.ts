import {
  ASSISTED_RUNS,
  COST_SAVING_BP,
  DEMOTION_GAP_BP,
  G3_DAYS,
  HELD_OUT_PASS_BP,
  PLAN_AGREEMENT_BP,
  QUALITY_GAP_BP,
  REVIEW_EVERY,
  SHADOW_RUNS,
  defaultTaskClasses,
  tierFor,
} from "@hades/learning";
import { DEPARTMENTS, HumanResources, MAX_FAILED_REVIEWS } from "@hades/org";
import { beforeAll, describe, expect, it } from "vitest";
import { grantViolation, loadAllPacks, type LoadedPack } from "../src/index";
import { runPackSop } from "./sop-harness";

/**
 * The full HR pack: Talent, Learning and Evaluation, and Performance. It advises on staffing, lessons,
 * retirement and graduation, and it cannot hire, retire, promote or widen anyone's hands. These tests
 * tie the graduation skill to the numbers the learning plane applies. Scripted executors, no model.
 */
let packs: LoadedPack[];
beforeAll(async () => {
  packs = await loadAllPacks();
});

const hr = () => packs.find((p) => p.manifest.id === "hr")!;
const skill = (name: string) => hr().skills.find((s) => s.skill.manifest.name === name)!.skill;
const sop = (id: string) => hr().sops.find((s) => s.id === id)!;
const pct = (bp: number) => bp / 100;

describe("HR: graduation review uses the learning plane's own thresholds", () => {
  const body = () => skill("graduation-review").body;

  it("every number in the skill is the constant the learning plane applies", () => {
    expect(body()).toContain(`${SHADOW_RUNS} shadow runs`);
    expect(body()).toContain(`plan agreement of at least ${pct(PLAN_AGREEMENT_BP)}%`);
    expect(body()).toContain(`pass rate of at least ${pct(HELD_OUT_PASS_BP)}%`);
    expect(body()).toContain(`${ASSISTED_RUNS} reviewed assisted runs`);
    expect(body()).toContain(`within ${pct(QUALITY_GAP_BP)} points of the teacher`);
    // The learning plane asks for at least 50% cheaper, review included: at most half the cost.
    expect(COST_SAVING_BP).toBe(5000);
    expect(body()).toContain("at most half the teacher's");
    expect(body()).toContain(`${G3_DAYS} days at G2`);
    expect(body()).toContain(`more than ${pct(DEMOTION_GAP_BP)} points under the teacher's`);
    expect(REVIEW_EVERY).toMatchObject({ G0: 1, G1: 1, G2: 5, G3: 20 });
    expect(body()).toContain("every run at G0 and G1");
    expect(body()).toContain(`one run in ${REVIEW_EVERY.G2} at G2`);
    expect(body()).toContain(`one run in ${REVIEW_EVERY.G3} at G3`);
  });

  it("a level moves the brain and never the hands", () => {
    expect(tierFor("G0")).toBe("teacher");
    expect(tierFor("G1")).toBe("own");
    expect(body()).toMatch(/moves the brain, never the hands/);
    expect(body()).toMatch(/the teacher at G0, the employee's own model from G1/);
    expect(body()).toMatch(/never changes what an employee's tools can reach/);
  });

  it("reserved task types graduate preparation only, as the learning plane classes them", () => {
    const cases: [string, string][] = [
      ["finance.payments", "money"],
      ["treasury-trading.paper-strategy", "trading"],
      ["marketing.publish-post", "publish"],
      ["ops.deploy", "cloud-resource"],
      ["data.delete-rows", "irreversible"],
      ["ops.credential-rotation", "credential"],
    ];
    for (const [taskType, cls] of cases) {
      expect(defaultTaskClasses(taskType), taskType).toContain(cls);
    }
    expect(body()).toMatch(
      /Money, trading, credential, cloud, publish and irreversible task types graduate preparation work only/,
    );
    expect(body()).toMatch(/needs a human-approved card/);
  });
});

describe("HR cannot promote, demote, retire or widen anyone's hands", () => {
  it("the only level tool is a read, and no HR tool writes anything but a proposal", () => {
    const grants = hr().roles.flatMap((r) => r.defaultGrants);
    const level = grants.filter((g) => g.tool.includes("level"));
    expect(level.map((g) => `${g.tool}:${g.classes}`)).toEqual(["org.level.read:read"]);
    for (const g of grants.filter((x) => x.classes.includes("write-local"))) {
      expect(g.tool).toBe("org.proposal.write");
    }
    // No tool in any pack promotes, demotes or sets a level. The HR ceiling is `org.*`, so the loader
    // cannot tell a level write from a proposal write by name; this pins what the packs hold.
    for (const p of packs) {
      const tools = [
        ...p.roles.flatMap((r) => r.defaultGrants.map((g) => g.tool)),
        ...p.skills.flatMap((x) => x.skill.manifest.requires.tools),
      ];
      expect(
        tools.filter((t) => /promot|demot|level\.(write|set|update)/.test(t)),
        p.manifest.id,
      ).toEqual([]);
    }
  });

  it("org itself has no promotion method for HR to call", () => {
    const methods = Object.getOwnPropertyNames(HumanResources.prototype);
    expect(methods.filter((m) => /promot|demot|setLevel|writeLevel/i.test(m))).toEqual([]);
    expect(methods).toContain("levelOf");
    expect(skill("graduation-review").body).toMatch(
      /learning plane writes every level and org never promotes/,
    );
    expect(skill("graduation-review").body).toMatch(
      /cannot promote or demote anyone, hire, retire/,
    );
  });

  it("a level is never grounds for retirement, and the 2 failed reviews rule is untouched", () => {
    const body = skill("graduation-review").body;
    expect(body).toMatch(/A demotion is not a failed review/);
    expect(body).toMatch(/never suggest retirement because of a level/);
    expect(sop("graduation-review-cycle").stages.deliver?.instructions).toMatch(
      /a level is never grounds for retirement/,
    );
    const review = skill("performance-review").body;
    expect(Number(/(\d+) failed reviews/.exec(review)?.[1])).toBe(MAX_FAILED_REVIEWS);
    expect(review).toMatch(/guardrail breach/i);
    expect(DEPARTMENTS.hr.guardrails.join(" ")).toMatch(
      /Retires an employee after 2 failed reviews/,
    );
  });

  it("the Learning and Evaluation role reads levels and writes proposals, within the ceiling", () => {
    const reviewer = hr().roles.find((r) => r.id === "learning-reviewer")!;
    expect(reviewer.defaultSkills).toEqual([
      "retro-lessons",
      "performance-review",
      "graduation-review",
    ]);
    expect(reviewer.defaultGrants.map((g) => g.tool).sort()).toEqual([
      "fs.read",
      "org.level.read",
      "org.proposal.write",
      "org.review.read",
      "org.roster.read",
      "org.ticket.read",
    ]);
    for (const g of reviewer.defaultGrants) expect(grantViolation(g, "hr")).toBeUndefined();
  });
});

describe("HR: the graduation review runs on the SOP engine", () => {
  it("is built by the learning reviewer and rechecked by talent, and delivers advice only", async () => {
    const def = sop("graduation-review-cycle");
    expect(def.taskTypes).toEqual(["hr.graduation-review"]);
    const run = await runPackSop(packs, def, "hr.graduation-review");
    expect(run.state.status).toBe("completed");
    expect(run.calls.find((c) => c.stage === "build")?.roleId).toBe("learning-reviewer");
    expect(run.calls.find((c) => c.stage === "verify")?.roleId).toBe("hr-talent");
    expect(def.stages.deliver?.instructions).toMatch(/promote and demote no one/);
  });

  it("a recheck that disagrees with the report sends the work back before delivery", async () => {
    const run = await runPackSop(packs, sop("graduation-review-cycle"), "hr.graduation-review", {
      verdict: (req) => (req.stage === "verify" && req.fixRound === 0 ? "fail" : "pass"),
    });
    expect(run.calls.filter((c) => c.stage === "build")).toHaveLength(2);
    expect(run.state.status).toBe("completed");
  });
});
