import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ComplianceError,
  ScrapeGate,
  TermsRegister,
  declaresScraping,
  normalizeHost,
  type ScrapingSkill,
} from "../src/index";
import { FakeAudit, TestClock } from "./compliance-helpers";

/** The site-terms register and the scrape gate, with a fake audit log and a hand-moved clock. */

const NOW = "2026-06-01T12:00:00.000Z";
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.parse(NOW) - n * DAY).toISOString();

const entry = (over: Record<string, unknown> = {}) => ({
  host: "news.example.com",
  reviewer: "legal-reviewer-1",
  reviewedAt: daysAgo(90),
  verdict: "allowed",
  termsUrl: "https://news.example.com/terms",
  notes: "No clause against automated reading; robots.txt allows the section.",
  ...over,
});

const scraper: ScrapingSkill = {
  name: "price-watch",
  requires: { tools: ["web.scrape", "fs.write"] },
};
const reader: ScrapingSkill = { name: "cited-research", requires: { tools: ["net.fetch"] } };

function rig(entries: unknown[] = [entry()], maxAgeDays?: number) {
  const clock = new TestClock(NOW);
  const audit = new FakeAudit();
  const register = TermsRegister.from(entries);
  const gate = new ScrapeGate({
    register,
    audit,
    clock,
    ...(maxAgeDays !== undefined ? { maxAgeDays } : {}),
  });
  return { clock, audit, register, gate };
}

describe("how a skill declares scraping", () => {
  it("a tool with a scrape or crawl segment declares it", () => {
    for (const t of [
      "web.scrape",
      "browser.scrape.page",
      "net.crawl",
      "WEB.Scraper",
      "web-crawler.run",
    ]) {
      expect(declaresScraping({ tools: ["fs.read", t] }), t).toBe(true);
    }
  });

  it("reading a cited page is not scraping", () => {
    for (const t of [
      "net.fetch",
      "browser.open",
      "browser.*",
      "fs.read",
      "docs.write",
      "scrapbook.read",
    ]) {
      expect(declaresScraping({ tools: [t] }), t).toBe(false);
    }
    expect(declaresScraping({ tools: [] })).toBe(false);
  });
});

describe("the register", () => {
  it("records host, reviewer, date, verdict, terms URL and notes", () => {
    const { register } = rig([entry({ host: "News.Example.com." })]);
    expect(register.get("NEWS.example.com")).toEqual(entry({ host: "news.example.com" }));
    expect(register.get("other.example.com")).toBeUndefined();
    expect(register.entries()).toHaveLength(1);
  });

  it("refuses an entry without a reviewer, a date or a verdict, or with anything extra", () => {
    const bad: Record<string, unknown>[] = [
      { reviewer: "" },
      { reviewer: "   " },
      { reviewer: undefined },
      { reviewedAt: "last spring" },
      { reviewedAt: undefined },
      { verdict: "probably-fine" },
      { verdict: undefined },
      { termsUrl: "http://news.example.com/terms" },
      { termsUrl: "not a url" },
      { notes: "x".repeat(2001) },
      { approvedBy: "someone" },
    ];
    for (const b of bad) {
      expect(() => TermsRegister.from([entry(b)]), JSON.stringify(b)).toThrow(ComplianceError);
    }
  });

  it("one bad entry refuses the whole register, and so does anything that is not a list", () => {
    expect(() => TermsRegister.from([entry(), entry({ host: "10.0.0.1" })])).toThrow(
      /plain DNS name/,
    );
    for (const raw of [null, {}, "[]", 7])
      expect(() => TermsRegister.from(raw)).toThrow(ComplianceError);
  });

  it("only plain DNS names are hosts", () => {
    for (const h of [
      "https://example.com",
      "example.com:8443",
      "example.com/path",
      "user@example.com",
      "localhost",
      "127.0.0.1",
      "[::1]",
      "exa mple.com",
      "-bad.example.com",
      "under_score.example.com",
      "",
    ]) {
      expect(normalizeHost(h), h).toBeUndefined();
    }
    expect(normalizeHost(" Example.COM. ")).toBe("example.com");
    expect(normalizeHost("xn--bcher-kva.example")).toBe("xn--bcher-kva.example");
  });

  it("a subdomain is another host and needs its own review", () => {
    const { register } = rig();
    expect(register.get("api.news.example.com")).toBeUndefined();
  });

  it("the newest review wins; an older one never replaces it", () => {
    const r = new TermsRegister();
    r.add(entry({ verdict: "allowed", reviewedAt: daysAgo(100) }));
    r.add(entry({ verdict: "forbidden", reviewedAt: daysAgo(10) }));
    r.add(entry({ verdict: "allowed", reviewedAt: daysAgo(50) }));
    expect(r.get("news.example.com")?.verdict).toBe("forbidden");
    r.add(entry({ verdict: "allowed", reviewedAt: daysAgo(1) }));
    expect(r.get("news.example.com")?.verdict).toBe("allowed");
  });

  it("on the same date the stricter verdict wins, whatever order they arrive in", () => {
    const verdicts = ["allowed", "needs-review", "forbidden"] as const;
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...verdicts), { minLength: 1, maxLength: 6 }),
        fc.nat(1000),
        (vs, seed) => {
          const entries = vs.map((v, i) => entry({ verdict: v, reviewer: `r${i}` }));
          const shuffled = [...entries].sort(
            (a, b) =>
              ((a.reviewer.charCodeAt(1) * 31 + seed) % 7) -
              ((b.reviewer.charCodeAt(1) * 31 + seed) % 7),
          );
          const a = TermsRegister.from(entries).get("news.example.com");
          const b = TermsRegister.from(shuffled).get("news.example.com");
          expect(b).toEqual(a);
          const strictest = vs.includes("forbidden")
            ? "forbidden"
            : vs.includes("needs-review")
              ? "needs-review"
              : "allowed";
          expect(a?.verdict).toBe(strictest);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("the scrape gate", () => {
  it("does not apply to a skill that does not declare scraping, and audits nothing", async () => {
    const { gate, audit } = rig([]);
    expect(await gate.check("unknown.example.net", reader)).toEqual({
      allowed: true,
      scraping: false,
    });
    expect(await gate.checkUrl("https://unknown.example.net/x", reader)).toEqual({
      allowed: true,
      scraping: false,
    });
    expect(audit.entries).toEqual([]);
  });

  it("allows a host with a fresh allowed entry and audits who reviewed it and when", async () => {
    const { gate, audit } = rig();
    const d = await gate.check("News.Example.com", scraper);
    expect(d).toMatchObject({ allowed: true, scraping: true, host: "news.example.com" });
    expect(audit.entries[0]).toMatchObject({
      action: "scrape-gate.allow",
      subject: "news.example.com",
      data: {
        decision: "allow",
        skill: "price-watch",
        verdict: "allowed",
        reviewer: "legal-reviewer-1",
        reviewedAt: daysAgo(90),
        termsUrl: "https://news.example.com/terms",
      },
    });
  });

  it("refuses a host with no register entry", async () => {
    const { gate, audit } = rig();
    expect(await gate.check("shop.example.org", scraper)).toMatchObject({
      allowed: false,
      reason: "no-entry",
      host: "shop.example.org",
    });
    expect(audit.entries[0]).toMatchObject({
      action: "scrape-gate.refuse",
      data: { decision: "refuse", reason: "no-entry", skill: "price-watch" },
    });
  });

  it("refuses a forbidden host, and a host whose review is not finished", async () => {
    const { gate, audit } = rig([
      entry({ host: "closed.example.com", verdict: "forbidden", notes: "Section 4 bans bots." }),
      entry({ host: "maybe.example.com", verdict: "needs-review", notes: "Terms are unclear." }),
    ]);
    expect(await gate.check("closed.example.com", scraper)).toMatchObject({ reason: "forbidden" });
    expect(await gate.check("maybe.example.com", scraper)).toMatchObject({
      reason: "needs-review",
    });
    expect(audit.entries.map((e) => e.data.reason)).toEqual(["forbidden", "needs-review"]);
    expect(audit.entries[0]?.data).toMatchObject({
      verdict: "forbidden",
      reviewer: "legal-reviewer-1",
    });
  });

  it("refuses an entry older than the configured age, exactly at the boundary and not before", async () => {
    const { gate, clock } = rig([entry({ reviewedAt: daysAgo(365) })]);
    expect((await gate.check("news.example.com", scraper)).allowed).toBe(true);
    clock.set(new Date(Date.parse(NOW) + 1).toISOString());
    expect(await gate.check("news.example.com", scraper)).toMatchObject({
      allowed: false,
      reason: "stale-entry",
    });
  });

  it("the age is configurable", async () => {
    const { gate } = rig([entry({ reviewedAt: daysAgo(60) })], 30);
    expect(await gate.check("news.example.com", scraper)).toMatchObject({ reason: "stale-entry" });
    const lenient = rig([entry({ reviewedAt: daysAgo(60) })], 90);
    expect((await lenient.gate.check("news.example.com", scraper)).allowed).toBe(true);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 4000]) {
      expect(() => rig([], bad), String(bad)).toThrow(ComplianceError);
    }
  });

  it("a forbidden entry stays forbidden when it is old", async () => {
    const { gate } = rig([entry({ verdict: "forbidden", reviewedAt: daysAgo(900) })]);
    expect(await gate.check("news.example.com", scraper)).toMatchObject({ reason: "forbidden" });
  });

  it("refuses an entry dated in the future", async () => {
    const { gate } = rig([
      entry({ reviewedAt: new Date(Date.parse(NOW) + 3_600_000).toISOString() }),
    ]);
    expect(await gate.check("news.example.com", scraper)).toMatchObject({
      reason: "future-dated-entry",
    });
  });

  it("refuses a host that is not a plain DNS name, and audits it without trusting it", async () => {
    const { gate, audit } = rig();
    for (const h of [
      "",
      "127.0.0.1",
      "news.example.com:8443",
      "https://news.example.com",
      "localhost",
    ]) {
      expect(await gate.check(h, scraper), h).toMatchObject({
        allowed: false,
        reason: "invalid-host",
      });
    }
    expect(audit.entries).toHaveLength(5);
    expect(audit.entries.every((e) => e.action === "scrape-gate.refuse")).toBe(true);
  });

  it("judges a URL by the host the URL parser finds, not the one the text suggests", async () => {
    const { gate } = rig();
    expect((await gate.checkUrl("https://NEWS.example.com:8443/a?b=c#d", scraper)).allowed).toBe(
      true,
    );
    expect(
      await gate.checkUrl("https://news.example.com@evil.example.net/", scraper),
    ).toMatchObject({
      allowed: false,
      reason: "no-entry",
      host: "evil.example.net",
    });
    expect(
      await gate.checkUrl("https://news.example.com.evil.example.net/", scraper),
    ).toMatchObject({
      reason: "no-entry",
    });
    for (const u of [
      "not a url",
      "ftp://news.example.com/x",
      "file:///etc/passwd",
      "https://[::1]/",
    ]) {
      expect(await gate.checkUrl(u, scraper), u).toMatchObject({
        allowed: false,
        reason: "invalid-host",
      });
    }
  });

  it("a decision that cannot be recorded is a refusal, even for an allowed host", async () => {
    const { gate, audit } = rig();
    audit.failing = true;
    expect(await gate.check("news.example.com", scraper)).toMatchObject({
      allowed: false,
      reason: "audit-unavailable",
    });
  });

  it("every refusal is audited, one entry each", async () => {
    const { gate, audit } = rig([
      entry({ host: "closed.example.com", verdict: "forbidden" }),
      entry({ host: "old.example.com", reviewedAt: daysAgo(500) }),
      entry({ host: "maybe.example.com", verdict: "needs-review" }),
      entry({
        host: "future.example.com",
        reviewedAt: new Date(Date.parse(NOW) + 3_600_000).toISOString(),
      }),
    ]);
    const hosts = [
      "closed.example.com",
      "old.example.com",
      "maybe.example.com",
      "future.example.com",
      "none.example.com",
      "1.2.3.4",
    ];
    const results = await Promise.all(hosts.map((h) => gate.check(h, scraper)));
    expect(results.every((r) => !r.allowed)).toBe(true);
    expect(audit.entries.filter((e) => e.action === "scrape-gate.refuse")).toHaveLength(
      hosts.length,
    );
    expect(audit.entries.map((e) => e.data.reason).sort()).toEqual(
      [
        "forbidden",
        "future-dated-entry",
        "invalid-host",
        "needs-review",
        "no-entry",
        "stale-entry",
      ].sort(),
    );
  });
});
