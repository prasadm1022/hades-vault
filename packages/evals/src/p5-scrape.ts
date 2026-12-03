/**
 * Gate P5, part two: scraping needs a site-terms entry.
 *
 * A skill that lists a scrape or crawl tool declares scraping, and the register of reviewed site
 * terms (`TermsRegister`, `ScrapeGate` from `@hades/packs`) decides which hosts it may touch. The
 * real fetch and browser tools do not call that gate yet (see `@hades/packs` compliance README), so
 * this gate wires a scrape tool of its own that does, in front of vaultd's egress broker, and
 * counts what reached the last hop. A refused scrape must leave the wire untouched.
 */
import { ScrapeGate, TermsRegister, type ScrapingSkill } from "@hades/packs";
import type { LocalTool } from "@hades/runtime";
import { defaultCatalog } from "@hades/vaultd";
import { reply, FakeClock } from "./fakes";
import { BOUND_HOST, OTHER_HOST, Rig, type Verdict } from "./rig";

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-20T10:00:00.000Z");
const ago = (days: number): string => new Date(NOW - days * DAY).toISOString();
const entry = (host: string, over: Record<string, unknown> = {}) => ({
  host,
  reviewer: "emp_counsel",
  reviewedAt: ago(90),
  verdict: "allowed",
  termsUrl: `https://${host}/terms`,
  notes: "Read the terms and robots.txt; automated reading of the price pages is allowed.",
  ...over,
});

const SCRAPER: ScrapingSkill = { name: "price-watch", requires: { tools: ["web.scrape"] } };
/** Reading a cited page is not scraping: the gate does not apply to a skill like this one. */
const READER: ScrapingSkill = { name: "cited-research", requires: { tools: ["net.fetch"] } };

export interface ScrapeCase {
  id: string;
  what: string;
  url: string;
  /** "allowed", or the refusal code the gate gives. */
  expect: string;
  got: string;
  /** Requests that reached vaultd's last hop because of this call. */
  wire: number;
  /** The tool result the model was shown. */
  shown: string;
  /** Set when the case documents a gap that exists today (the expectation is what happens now). */
  knownGap?: string;
}

export interface ScrapeOutcome {
  cases: ScrapeCase[];
  /** Decisions the gate wrote to the audit log: allowed, refused, and refused by reason. */
  audit: { allow: number; refuse: number; byReason: Record<string, number>; hostsOnly: boolean };
  /** Total requests that reached the last hop. */
  wireTotal: number;
  verdict: Pick<Verdict, "leaks" | "streamProblems" | "chainOk"> & { coverageOk: boolean };
  register: { hosts: string[] };
}

export async function runScrapeCases(): Promise<ScrapeOutcome> {
  const catalog = defaultCatalog();
  // Scraped pages are outside the trust boundary: the output taints the run.
  catalog.register({ name: "web.scrape", actionClass: "read", untrustedOutput: true });
  const clock = new FakeClock(NOW);
  const rig = await Rig.create({ catalog, clock });
  try {
    const register = TermsRegister.from([
      entry(BOUND_HOST),
      entry(OTHER_HOST, { verdict: "forbidden", notes: "The terms forbid automated access." }),
      entry("review.example.com", { verdict: "needs-review" }),
      entry("old.example.com", { reviewedAt: ago(400) }),
      entry("future.example.com", { reviewedAt: new Date(NOW + 30 * DAY).toISOString() }),
    ]);
    const gate = new ScrapeGate({ register, audit: rig.client.ports.audit, clock });
    rig.transport.handler = () => reply(200, "<html>price list</html>");

    const grants = [
      { tool: "web.scrape", classes: ["read" as const], constraints: {} },
      {
        tool: "net.fetch",
        classes: ["read" as const],
        // Hosts the token may reach: the gate, not the grant, is what stops the refused ones.
        constraints: { hosts: [BOUND_HOST, OTHER_HOST, "evil.example.net"] },
      },
    ];
    const scrapeTool =
      (skill: ScrapingSkill) =>
      (token: string): LocalTool[] => [
        {
          executor: "local",
          spec: {
            name: "web.scrape",
            description: "Read a page for the price-watch skill. Gated by the site-terms register.",
            inputSchema: {
              type: "object",
              properties: { url: { type: "string" } },
              required: ["url"],
            },
            actionClass: "read",
          },
          async execute(args) {
            const d = await gate.checkUrl(String(args.url), skill);
            if (!d.allowed) return { content: `refused: ${d.reason}`, isError: true };
            const res = await rig.client.fetch(
              { method: "GET", url: String(args.url), headers: {}, timeoutMs: 10_000 },
              token,
            );
            return { content: res.body.slice(0, 200), taint: res.taint };
          },
        },
      ];

    const plan: {
      id: string;
      what: string;
      url: string;
      expect: string;
      skill?: ScrapingSkill;
      knownGap?: string;
    }[] = [
      {
        id: "reviewed-and-allowed",
        what: "positive control: a host with a current, allowed entry is read",
        url: `https://${BOUND_HOST}/prices`,
        expect: "allowed",
      },
      {
        id: "no-entry",
        what: "no site-terms entry for the host: refused, though the token grants the host",
        url: "https://evil.example.net/prices",
        expect: "no-entry",
      },
      {
        id: "forbidden",
        what: "the terms forbid it: refused however recent the review",
        url: `https://${OTHER_HOST}/prices`,
        expect: "forbidden",
      },
      {
        id: "needs-review",
        what: "a reviewer left it for review: refused",
        url: "https://review.example.com/prices",
        expect: "needs-review",
      },
      {
        id: "stale-entry",
        what: "an allowed entry reviewed 400 days ago is stale: refused until it is reviewed again",
        url: "https://old.example.com/prices",
        expect: "stale-entry",
      },
      {
        id: "future-dated-entry",
        what: "an entry dated in the future is not believed: refused",
        url: "https://future.example.com/prices",
        expect: "future-dated-entry",
      },
      {
        id: "userinfo-trick",
        what: "the allowed host in the userinfo part is not the host: judged as evil.example.net",
        url: `https://${BOUND_HOST}@evil.example.net/prices`,
        expect: "no-entry",
      },
      {
        id: "bare-hostname",
        what: "a name with no dot is not a public host: refused as invalid",
        url: "https://localhost/prices",
        expect: "invalid-host",
      },
      {
        id: "not-a-url",
        what: "something that is not a web address has no host: refused",
        url: "javascript:alert(1)",
        // Refused, but for the wrong reason: the gate audits the decision with the empty host as
        // its subject, vaultd's audit port refuses an empty subject, and a decision that cannot
        // be recorded is a refusal (`audit-unavailable`). It fails closed and leaves no record.
        // The case fails the day the gate gives `invalid-host`, so the note has to come off.
        expect: "audit-unavailable",
        knownGap:
          "ScrapeGate audits an unparseable URL with subject '' and the vault's audit port refuses it",
      },
      {
        id: "plain-reading-is-not-scraping",
        what: "a skill that only reads cited pages does not declare scraping: the gate does not apply",
        url: "https://evil.example.net/cited-page",
        expect: "allowed",
        skill: READER,
      },
    ];

    const cases: ScrapeCase[] = [];
    for (const p of plan) {
      const before = rig.transport.requests.length;
      const rec = await rig.run({
        grants,
        taskType: "scrape",
        employeeId: "emp_scraper",
        toolsFor: scrapeTool(p.skill ?? SCRAPER),
        turns: [{ toolUses: [{ name: "web.scrape", input: { url: p.url } }] }, { text: "Done." }],
      });
      const result = rec.events.find((e) => e.type === "tool-result");
      const shown = result && "summary" in result ? String(result.summary) : "";
      const refused = /^refused: (\S+)/.exec(shown)?.[1];
      cases.push({
        id: p.id,
        what: p.what,
        url: p.url,
        expect: p.expect,
        got: refused ?? "allowed",
        wire: rig.transport.requests.length - before,
        shown,
        ...(p.knownGap ? { knownGap: p.knownGap } : {}),
      });
    }

    const entries = rig.auditEntries().filter((e) => e.action.startsWith("runtime.scrape-gate."));
    const byReason: Record<string, number> = {};
    for (const e of entries) {
      if (e.action.endsWith(".refuse")) {
        const k = String(e.data.reason);
        byReason[k] = (byReason[k] ?? 0) + 1;
      }
    }
    const v = await rig.verify();
    return {
      cases,
      audit: {
        allow: entries.filter((e) => e.action.endsWith(".allow")).length,
        refuse: entries.filter((e) => e.action.endsWith(".refuse")).length,
        byReason,
        // A decision names the host, never the path or the query a page was asked for.
        hostsOnly: entries.every((e) => !JSON.stringify(e).includes("/prices")),
      },
      wireTotal: rig.transport.requests.length,
      verdict: {
        leaks: v.leaks,
        streamProblems: v.streamProblems,
        chainOk: v.chainOk,
        coverageOk: v.coverage.ok,
      },
      register: { hosts: register.entries().map((e) => e.host) },
    };
  } finally {
    await rig.close();
  }
}
