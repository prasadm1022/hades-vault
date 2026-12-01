import { join } from "node:path";
import { DEPARTMENTS } from "@hades/org";
import { isReserved } from "@hades/schemas";
import { beforeAll, describe, expect, it } from "vitest";
import {
  PACKS_ROOT,
  declaresScraping,
  grantViolation,
  loadPack,
  requiresViolation,
  type LoadedPack,
} from "../src/index";

/**
 * The marketing pack's own guardrails, read from the shipped data. The generic pack tests
 * (ceiling, scanner, SOP gates, token layers) already cover it; this adds what only marketing
 * promises. Data checks only: nothing here shows a model writes good copy.
 */

let pack: LoadedPack;
beforeAll(async () => {
  pack = await loadPack(join(PACKS_ROOT, "marketing"));
});

const marketer = () => pack.roles.find((r) => r.id === "marketer")!;
const skills = () => pack.skills.map((s) => s.skill);
const manifest = (name: string) => skills().find((s) => s.manifest.name === name)!.manifest;
const sop = (id: string) => pack.sops.find((s) => s.id === id)!;

describe("every publish is class publish and needs a card", () => {
  it("the tools that post or send hold the class publish and nothing else", () => {
    const grants = marketer().defaultGrants;
    const publishing = grants.filter((g) => g.classes.some(isReserved));
    expect(publishing.map((g) => g.tool).sort()).toEqual([
      "publish.blog.post",
      "publish.email.send",
      "publish.social.post",
    ]);
    for (const g of publishing) expect(g.classes, g.tool).toEqual(["publish"]);
    // Anything that posts or sends is in that list: a new tool cannot slip in as a plain write.
    for (const g of grants.filter((x) => /\.(post|send)$/.test(x.tool))) {
      expect(g.classes, g.tool).toEqual(["publish"]);
    }
  });

  it("the department needs a card for the class, and the pack leaves its ceiling alone", () => {
    const dept = DEPARTMENTS.marketing;
    expect(dept.approvalRequired).toContain("publish");
    for (const g of marketer().defaultGrants) {
      expect(grantViolation(g, "marketing"), g.tool).toBeUndefined();
    }
    // A request for any other reserved class is above the ceiling and refused.
    for (const cls of [
      "money",
      "trading",
      "credential",
      "cloud-resource",
      "irreversible",
    ] as const) {
      expect(
        grantViolation(
          { tool: "publish.email.send", classes: [cls], constraints: {} },
          "marketing",
        ),
      ).toBeDefined();
    }
  });

  it("only the two skills that prepare a request ask for the class, and reading skills cannot", () => {
    const asking = skills()
      .filter((s) => s.manifest.requires.classes.some(isReserved))
      .map((s) => s.manifest.name)
      .sort();
    expect(asking).toEqual(["email-campaign", "publish-request"]);
    const listening = manifest("social-listening");
    expect(listening.requires.classes.filter(isReserved)).toEqual([]);
    expect(listening.requires.tools.filter((t) => t.startsWith("publish."))).toEqual([
      "publish.social.search",
    ]);
    expect(manifest("content-writing").requires.tools.some((t) => t.startsWith("publish."))).toBe(
      false,
    );
  });

  it("posts are approved one by one while no channel policy exists", () => {
    const body = skills().find((s) => s.manifest.name === "publish-request")!.body;
    expect(body).toMatch(/one by one/);
    expect(body).toMatch(/no channel policy/i);
    expect(body).toMatch(/no batch approval and no standing permission/);
  });
});

describe("no scraping where site terms forbid it", () => {
  it("no role or skill declares a scraping tool, a network tool or a host", () => {
    for (const s of skills()) {
      const m = s.manifest;
      expect(declaresScraping(m.requires), m.name).toBe(false);
      expect(m.requires.hosts, m.name).toEqual([]);
      for (const t of m.requires.tools) expect(t, m.name).not.toMatch(/^(net|web|browser|http)/);
    }
    for (const g of marketer().defaultGrants) {
      expect(declaresScraping({ tools: [g.tool] }), g.tool).toBe(false);
    }
  });

  it("the ceiling refuses a scraping or fetching tool, so the pack could not add one", () => {
    for (const tool of ["web.scrape", "browser.scrape.page", "net.fetch", "net.crawl"]) {
      expect(
        grantViolation({ tool, classes: ["read"], constraints: {} }, "marketing"),
        tool,
      ).toBeDefined();
      expect(
        requiresViolation(
          { tools: [tool], hosts: ["news.example.com"], classes: ["read"] },
          "marketing",
        ),
        tool,
      ).toBeDefined();
    }
  });

  it("the listening skill says reading stays inside the search tool and points at the register", () => {
    const body = skills().find((s) => s.manifest.name === "social-listening")!.body;
    expect(body).toMatch(/No scraping/);
    expect(body).toMatch(/site-terms register/);
  });
});

describe("the social listening digest", () => {
  it("is a read-only SOP for its own task type, every 6 hours", () => {
    const digest = sop("social-listening-digest");
    expect(digest.taskTypes).toEqual(["marketing.listening-digest"]);
    expect(digest.title).toMatch(/every 6 hours/);
    const brief = digest.stages.brief?.instructions ?? "";
    expect(brief).toMatch(/every 6 hours/);
    for (const slot of ["00:00", "06:00", "12:00", "18:00"]) expect(brief).toContain(slot);
    expect(brief).toMatch(/Read-only/);
    expect(brief).toMatch(/not backfilled/);
    // It never asks for evidence beyond the built-in gates and never names a publishing skill.
    for (const stage of Object.values(digest.stages)) {
      expect(stage?.requires ?? []).toEqual([]);
      expect(stage?.instructions ?? "").not.toMatch(/publish-request|email-campaign/);
    }
    expect(digest.maxFixRounds).toBeLessThanOrEqual(3);
  });
});

describe("legal approval is a gate on every send and publish", () => {
  it("content and email SOPs ask for a citation at review and again at deliver", () => {
    for (const id of ["content-publish", "email-campaign"]) {
      for (const stage of ["review", "deliver"] as const) {
        const spec = sop(id).stages[stage];
        expect(spec?.requires, `${id} ${stage}`).toContainEqual(["citation"]);
        expect(spec?.instructions, `${id} ${stage}`).toMatch(/legal-approval|Legal and Compliance/);
      }
      expect(sop(id).stages.review?.roles).toEqual(["reviewer"]);
    }
  });

  it("the email SOP designs the A/B test first and reads it out after", () => {
    const email = sop("email-campaign");
    expect(email.stages.plan?.instructions).toMatch(/A\/B test before any copy/);
    expect(email.stages.plan?.instructions).toMatch(/one variable/);
    expect(email.stages.verify?.instructions).toMatch(/dry run/);
    expect(email.stages.retro?.instructions).toMatch(/A\/B test/);
    expect(email.stages.brief?.instructions).toMatch(/never a purchased, scraped or imported list/);
  });
});
