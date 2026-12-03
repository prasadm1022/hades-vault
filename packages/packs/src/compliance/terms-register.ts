import { IsoTimestamp, type AuditPort } from "@hades/schemas";
import { z } from "zod";
import {
  CLOCK_SKEW_MS,
  ComplianceError,
  DAY_MS,
  firstIssue,
  systemClock,
  type Clock,
} from "./common";

/**
 * Site-terms register: no scraping without a recorded review of the site's terms.
 *
 * A skill declares scraping with a marker in `requires.tools` (see `declaresScraping`, for
 * example `web.scrape`). Whenever such a skill is about to touch a host, the fetch or browser
 * tool asks `ScrapeGate.check(host, skill)`. The gate refuses a host with no entry, a host whose
 * terms were judged forbidden or not yet decided, and an entry older than the configured age
 * (terms change). Every decision for a scraping skill is audited.
 *
 * The register is read-only for the gate and for agents. Entries come from a human reviewer
 * (a reviewed file or the console); an agent that could add an `allowed` entry could waive the
 * control, so nothing in this module hands the writer to a tool.
 */

export const TERMS_VERDICTS = ["allowed", "forbidden", "needs-review"] as const;
export type TermsVerdict = (typeof TERMS_VERDICTS)[number];

/** Most restrictive wins when two reviews carry the same date. */
const RESTRICTIVENESS: Record<TermsVerdict, number> = {
  allowed: 0,
  "needs-review": 1,
  forbidden: 2,
};

/**
 * One canonical spelling of a host, or undefined when `raw` is not a plain DNS name: no scheme,
 * port, path or credentials, no IP address, at least two labels. Subdomains are different hosts
 * and each needs its own review.
 */
export function normalizeHost(raw: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const h = raw.trim().toLowerCase().replace(/\.$/, "");
  if (h.length === 0 || h.length > 253) return undefined;
  const labels = h.split(".");
  if (labels.length < 2) return undefined;
  if (!labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return undefined;
  // A real name's top label has a letter; an all-digit one is an IPv4 address.
  return /[a-z]/.test(labels[labels.length - 1] ?? "") ? h : undefined;
}

export const TermsEntry = z.strictObject({
  host: z.string().min(1).max(253),
  /** Who read the terms: a person or the Legal and Compliance reviewer. */
  reviewer: z.string().trim().min(1).max(120),
  reviewedAt: IsoTimestamp,
  verdict: z.enum(TERMS_VERDICTS),
  /** Where the terms were read. */
  termsUrl: z
    .url()
    .max(2000)
    .refine((u) => u.startsWith("https://"), "the terms URL must be https"),
  notes: z.string().trim().max(2000).default(""),
});
export type TermsEntry = z.infer<typeof TermsEntry>;

/** What the gate sees: a lookup and nothing that writes. */
export interface TermsLookup {
  get(host: string): TermsEntry | undefined;
}

/** Total order so that the newest review wins whatever order entries arrive in. */
function compareEntries(a: TermsEntry, b: TermsEntry): number {
  return (
    Date.parse(a.reviewedAt) - Date.parse(b.reviewedAt) ||
    RESTRICTIVENESS[a.verdict] - RESTRICTIVENESS[b.verdict] ||
    (a.reviewer < b.reviewer ? -1 : a.reviewer > b.reviewer ? 1 : 0) ||
    (a.termsUrl < b.termsUrl ? -1 : a.termsUrl > b.termsUrl ? 1 : 0) ||
    (a.notes < b.notes ? -1 : a.notes > b.notes ? 1 : 0)
  );
}

export const MAX_REGISTER_ENTRIES = 10_000;

export class TermsRegister implements TermsLookup {
  private readonly byHost = new Map<string, TermsEntry>();

  /** Load a reviewed file's entries. One bad entry refuses the whole register (fail closed). */
  static from(raw: unknown): TermsRegister {
    if (!Array.isArray(raw)) {
      throw new ComplianceError("invalid-record", "terms register: expected a list of entries");
    }
    if (raw.length > MAX_REGISTER_ENTRIES) {
      throw new ComplianceError("invalid-record", "terms register: too many entries");
    }
    const register = new TermsRegister();
    for (const e of raw) register.add(e);
    return register;
  }

  /** The newest review of a host is the one that counts; an older one never replaces it. */
  add(raw: unknown): TermsEntry {
    const p = TermsEntry.safeParse(raw);
    if (!p.success) throw new ComplianceError("invalid-record", `terms: ${firstIssue(p.error)}`);
    const host = normalizeHost(p.data.host);
    if (!host) throw new ComplianceError("invalid-record", "terms: host is not a plain DNS name");
    const entry = { ...p.data, host };
    const prev = this.byHost.get(host);
    if (prev && compareEntries(entry, prev) <= 0) return prev;
    this.byHost.set(host, entry);
    return entry;
  }

  get(host: string): TermsEntry | undefined {
    const h = normalizeHost(host);
    return h === undefined ? undefined : this.byHost.get(h);
  }

  entries(): TermsEntry[] {
    return [...this.byHost.values()].sort((a, b) => (a.host < b.host ? -1 : 1));
  }
}

/** Words in a tool name that mean it reads sites in bulk. Matched per segment, not as substrings. */
export const SCRAPE_MARKERS: readonly string[] = [
  "scrape",
  "scraper",
  "scraping",
  "crawl",
  "crawler",
  "crawling",
];

/**
 * A skill declares scraping by listing a tool with one of the markers as a name segment:
 * `web.scrape`, `browser.scrape.page`, `net.crawl`. Plain `net.fetch` and `browser.*` do not
 * declare it: reading a cited page is not scraping, and the gate would otherwise refuse every
 * research skill.
 */
export function declaresScraping(requires: { tools: readonly string[] }): boolean {
  return requires.tools.some((t) =>
    t
      .toLowerCase()
      .split(/[.\-_*]/)
      .some((seg) => SCRAPE_MARKERS.includes(seg)),
  );
}

/** The part of a skill manifest the gate reads. A `SkillManifest` fits. */
export interface ScrapingSkill {
  name: string;
  requires: { tools: readonly string[] };
}

export type ScrapeRefusal =
  | "invalid-host"
  | "no-entry"
  | "forbidden"
  | "needs-review"
  | "stale-entry"
  | "future-dated-entry"
  | "audit-unavailable";

export type ScrapeDecision =
  /** The skill does not declare scraping: the gate does not apply and nothing is audited. */
  | { allowed: true; scraping: false }
  | { allowed: true; scraping: true; host: string; entry: TermsEntry }
  | { allowed: false; scraping: true; host: string; reason: ScrapeRefusal; entry?: TermsEntry };

export interface ScrapeGateOptions {
  register: TermsLookup;
  audit: AuditPort;
  clock?: Clock;
  /** A review older than this is stale and the host must be reviewed again. Default 365. */
  maxAgeDays?: number;
  actor?: string;
}

export class ScrapeGate {
  private readonly register: TermsLookup;
  private readonly audit: AuditPort;
  private readonly clock: Clock;
  private readonly maxAgeMs: number;
  private readonly actor: string;

  constructor(opts: ScrapeGateOptions) {
    const days = opts.maxAgeDays ?? 365;
    if (!Number.isFinite(days) || days <= 0 || days > 3650) {
      throw new ComplianceError("invalid-config", "maxAgeDays must be between 0 and 3650");
    }
    this.register = opts.register;
    this.audit = opts.audit;
    this.clock = opts.clock ?? systemClock;
    this.maxAgeMs = days * DAY_MS;
    this.actor = opts.actor ?? "scrape-gate";
  }

  /** The fetch and browser tools call this with the host they are about to touch. */
  async check(host: string, skill: ScrapingSkill): Promise<ScrapeDecision> {
    if (!declaresScraping(skill.requires)) return { allowed: true, scraping: false };
    const h = normalizeHost(host);
    if (h === undefined) {
      return this.finish(
        {
          allowed: false,
          scraping: true,
          host: String(host).slice(0, 253),
          reason: "invalid-host",
        },
        skill,
      );
    }
    const entry = this.register.get(h);
    const refuse = (reason: ScrapeRefusal): Promise<ScrapeDecision> =>
      this.finish(
        { allowed: false, scraping: true, host: h, reason, ...(entry ? { entry } : {}) },
        skill,
      );
    if (!entry) return refuse("no-entry");
    // A verdict that is not "allowed" holds however old the entry is.
    if (entry.verdict === "forbidden") return refuse("forbidden");
    if (entry.verdict === "needs-review") return refuse("needs-review");
    const age = this.clock.now().getTime() - Date.parse(entry.reviewedAt);
    if (age < -CLOCK_SKEW_MS) return refuse("future-dated-entry");
    if (age > this.maxAgeMs) return refuse("stale-entry");
    return this.finish({ allowed: true, scraping: true, host: h, entry }, skill);
  }

  /**
   * The same check for a URL. Only the URL parser's own hostname is used, so
   * `https://allowed.example@other.example/` is judged as `other.example`.
   */
  async checkUrl(url: string, skill: ScrapingSkill): Promise<ScrapeDecision> {
    if (!declaresScraping(skill.requires)) return { allowed: true, scraping: false };
    let host = "";
    try {
      const u = new URL(url);
      if (u.protocol === "https:" || u.protocol === "http:") host = u.hostname;
    } catch {
      // Not a URL: the empty host is refused as invalid, and audited.
    }
    return this.check(host, skill);
  }

  /** The audit entry is part of the decision: an allow that cannot be recorded is a refusal. */
  private async finish(d: ScrapeDecision, skill: ScrapingSkill): Promise<ScrapeDecision> {
    if (!d.scraping) return d;
    const entry = "entry" in d ? d.entry : undefined;
    try {
      await this.audit.append({
        actor: this.actor,
        action: d.allowed ? "scrape-gate.allow" : "scrape-gate.refuse",
        // The audit port refuses an empty subject; an address with no host is still recorded.
        subject: d.host.length > 0 ? d.host : "(no host)",
        data: {
          decision: d.allowed ? "allow" : "refuse",
          ...(d.allowed ? {} : { reason: d.reason }),
          skill: skill.name,
          ...(entry
            ? {
                verdict: entry.verdict,
                reviewer: entry.reviewer,
                reviewedAt: entry.reviewedAt,
                termsUrl: entry.termsUrl,
              }
            : {}),
        },
      });
      return d;
    } catch {
      return { allowed: false, scraping: true, host: d.host, reason: "audit-unavailable" };
    }
  }
}
