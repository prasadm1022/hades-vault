/**
 * Preflight for tools that read web pages (`net.fetch`, browser tools, anything given a URL).
 *
 * The runtime does not decide who may read which site: that is a policy kept elsewhere (the
 * site-terms register of `@hades/packs`, wired in by the CLI). It only offers a place to ask. When
 * a `ScrapePreflight` is supplied, every tool call that carries a host goes through it before the
 * call reaches the gateway, so a refused host never reaches vaultd and never opens an approval
 * card. With none supplied, nothing changes: the default allows.
 *
 * Fail closed: a preflight that throws, answers something other than exactly `{ allow: true }`,
 * or is handed more hosts than the runtime will check, refuses the call. A web tool whose
 * arguments hold no readable host is asked about the empty host, which a preflight that cares
 * (a scraping skill) refuses and one that does not care allows.
 *
 * Hosts come from what the model wrote, so they are parsed defensively: only the URL parser's own
 * hostname is used (`https://allowed.example@other.example/` is `other.example`), schemes other
 * than http and https count as no host, and the number and size of values read are capped.
 */

/** What a preflight is told about the call besides the host. */
export interface ScrapePreflightContext {
  runId: string;
  employeeId: string;
  ticketId?: string;
  /** The ticket's task type: the policy side uses it to find the skills in use. */
  taskType: string;
  /** The model-facing tool name, for example `net.fetch`. */
  tool: string;
}

export type ScrapePreflightDecision = { allow: true } | { deny: true; reason: string };

/** Asked once per distinct host a call is about to touch. */
export type ScrapePreflight = (
  host: string,
  ctx: ScrapePreflightContext,
) => ScrapePreflightDecision | Promise<ScrapePreflightDecision>;

/** Name segments that mark a tool as one that reads web pages. */
const WEB_SEGMENTS: ReadonlySet<string> = new Set([
  "fetch",
  "browser",
  "browse",
  "web",
  "crawl",
  "crawler",
  "scrape",
  "scraper",
  "scraping",
  "http",
  "https",
  "navigate",
  "playwright",
  "puppeteer",
]);

/** Argument names that carry a URL for any tool, web-named or not. */
const URL_KEYS: ReadonlySet<string> = new Set([
  "url",
  "uri",
  "href",
  "link",
  "urls",
  "links",
  "start_url",
  "starturl",
]);

const MAX_HOSTS = 20;
const MAX_VALUES = 100;
const MAX_URL_CHARS = 4096;
const MAX_DEPTH = 3;

export const isWebTool = (name: string): boolean =>
  name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((seg) => WEB_SEGMENTS.has(seg));

/** The hostname of an absolute http(s) URL, or "" for anything else. */
function hostOf(raw: string): string {
  if (raw.length > MAX_URL_CHARS) return "";
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.hostname.toLowerCase() : "";
  } catch {
    return "";
  }
}

const looksLikeUrl = (s: string): boolean => /^\s*https?:\/\//i.test(s);

/**
 * Every host a call is about to touch, in first-seen order, without duplicates. Empty when the
 * call touches none; `""` stands for "a URL was given but no host could be read from it" and for
 * a web tool called with no URL at all.
 */
export function hostsOfCall(tool: string, args: Record<string, unknown>): string[] {
  const web = isWebTool(tool);
  const hosts = new Set<string>();
  let seen = 0;
  const walk = (v: unknown, keyed: boolean, depth: number): void => {
    if (seen >= MAX_VALUES || depth > MAX_DEPTH) return;
    if (typeof v === "string") {
      seen++;
      // What looks like an http(s) URL counts in a named URL argument of any tool, and anywhere
      // in a web tool's arguments. A named URL argument of a web tool that is not one is a host
      // nobody can read, which is asked about as "" (a scraping skill's answer is no).
      if (looksLikeUrl(v)) {
        if (keyed || web) hosts.add(hostOf(v));
      } else if (keyed && web) hosts.add("");
    } else if (Array.isArray(v)) {
      for (const item of v) walk(item, keyed, depth + 1);
    } else if (v !== null && typeof v === "object") {
      for (const [k, item] of Object.entries(v as Record<string, unknown>)) {
        walk(item, keyed || URL_KEYS.has(k.toLowerCase()), depth + 1);
      }
    }
  };
  walk(args, false, 0);
  if (web && hosts.size === 0) hosts.add("");
  return [...hosts];
}

export type PreflightOutcome = { ok: true } | { ok: false; reason: string };

/** Runs the preflight for every host of the call. The first refusal wins. */
export async function runPreflight(
  preflight: ScrapePreflight,
  args: Record<string, unknown>,
  ctx: ScrapePreflightContext,
): Promise<PreflightOutcome> {
  const hosts = hostsOfCall(ctx.tool, args);
  if (hosts.length > MAX_HOSTS) return { ok: false, reason: "the call names too many hosts" };
  for (const host of hosts) {
    let d: unknown;
    try {
      d = await preflight(host, ctx);
    } catch {
      return { ok: false, reason: "the scrape preflight failed, so the call was not made" };
    }
    if (isRecord(d) && d.allow === true && !("deny" in d)) continue;
    const reason =
      isRecord(d) && d.deny === true && typeof d.reason === "string" && d.reason.length > 0
        ? d.reason
        : "the scrape preflight did not allow this call";
    return { ok: false, reason };
  }
  return { ok: true };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
