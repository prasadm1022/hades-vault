/**
 * `git.draft_pr` (HV-067): open a DRAFT pull request on GitHub through the egress port.
 *
 * What this tool is, and what it deliberately is not:
 * - It is a `write-external` tool. The gateway mints and consumes a single-use receipt bound to
 *   `hashArgs("git.draft_pr", args)` before it runs, and the tool refuses to send anything unless
 *   that receipt exists (defence in depth, like `gh`).
 * - `draft: true` is written by this file, never by the model. The argument schema is strict, so a
 *   call that tries to pass `draft`, `merge`, `auto_merge` or `deploy` is rejected before any
 *   request is built. The response is checked too: a pull request that GitHub did not create as a
 *   draft is reported as a failure, loudly, with its URL.
 * - Merging, marking a pull request ready for review and deploying are NOT offered as tools. They
 *   are reserved actions (see `DRAFT_PR_RESERVED`): a human-approved card is needed for each, and
 *   a tainted run cannot have them. vaultd classifies any tool it does not know as
 *   `irreversible`, so leaving them out is also what keeps them reserved.
 * - The request leaves only through the `EgressPort` (`net.fetch` in the gateway), which applies
 *   the host allowlist and injects the credential by handle at the last hop. This file holds the
 *   handle, never a value, and never sets an `Authorization` header.
 */
import { z } from "zod";
import {
  SecretHandle,
  type ActionClass,
  type EgressPort,
  type EgressRequest,
  type EgressResponse,
} from "@hades/schemas";
import {
  jsonSchema,
  parseArgs,
  ToolInputError,
  type LocalTool,
  type ToolContext,
  type ToolExecResult,
} from "./registry";

export const DRAFT_PR_TOOL = "git.draft_pr";

/** The class vaultd's catalog should give `git.draft_pr` (policy receipt, no card). */
export const DRAFT_PR_CLASS: ActionClass = "write-external";

/**
 * Actions next to opening a draft PR that this runtime never offers as tools, with the class a
 * catalog must give them. All are reserved: a human-approved card for every call, never in a
 * tainted run, never auto-approved. Anything not in the catalog is `irreversible` anyway.
 */
export const DRAFT_PR_RESERVED = {
  "git.merge_pr": "irreversible",
  "git.mark_ready": "publish",
  "deploy.production": "cloud-resource",
} as const satisfies Record<string, ActionClass>;

const REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,200}$/;

/** A plain branch name by the rules of `git check-ref-format`: not a flag, not a path trick. */
const isPlainBranch = (s: string): boolean =>
  !s.startsWith("-") &&
  !s.startsWith("/") &&
  !s.endsWith("/") &&
  !s.endsWith(".") &&
  !s.endsWith(".lock") &&
  !s.includes("..") &&
  !s.includes("//") &&
  !s.split("/").some((part) => part.startsWith("."));

const branch = z
  .string()
  .regex(BRANCH_RE, "invalid branch name")
  .refine(isPlainBranch, "invalid branch name");
/** `branch`, or `owner:branch` for a pull request from a fork. */
const head = z
  .string()
  .max(240)
  .refine((s) => {
    const m = /^(?:([A-Za-z0-9-]{1,39}):)?(.+)$/.exec(s);
    return m !== null && branch.safeParse(m[2]).success;
  }, "invalid head");

const Args = z.strictObject({
  repo: z.string().regex(REPO_RE, "expected owner/name").describe("Repository as owner/name."),
  title: z.string().trim().min(1).max(256),
  body: z.string().max(60_000).optional(),
  head: head.describe("Branch with the changes, or owner:branch for a fork."),
  base: branch.describe("Branch the changes would be merged into."),
});

/** What we read from GitHub's answer. Everything else in it is dropped. */
const Created = z.object({
  number: z.int().positive(),
  html_url: z.url(),
  draft: z.boolean(),
  state: z.string().max(40).optional(),
});

export interface DraftPrToolOptions {
  /** The gateway's egress port (`net.fetch` with full policy). The only way out. */
  egress: EgressPort;
  /**
   * The run's capability token, for the egress call. A function so a registry that is built once
   * can still hand each run its own token.
   */
  token: string | ((ctx: ToolContext) => string | Promise<string>);
  /** Handle of the stored GitHub credential, `hv-secret://...`. Never a value. */
  credential: string;
  /** Repositories (`owner/name`) this tool may open pull requests in. Required: fail closed. */
  repos: readonly string[];
  /** `https://api.github.com` by default; GitHub Enterprise uses `https://<host>/api/v3`. */
  apiBase?: string;
  timeoutMs?: number;
}

const lower = (s: string): string => s.toLowerCase();
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}...` : s);
const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Same shape as the grant syntax: an exact host, or `*.suffix` for its subdomains. */
function hostAllowed(patterns: readonly string[], host: string): boolean {
  const h = lower(host);
  return patterns.some((p) => {
    const x = lower(p);
    return x.startsWith("*.") ? h.endsWith(x.slice(1)) : h === x;
  });
}

export function createDraftPrTool(o: DraftPrToolOptions): LocalTool {
  const credential = SecretHandle.safeParse(o.credential);
  if (!credential.success)
    throw new TypeError("createDraftPrTool: credential must be a secret handle (hv-secret://...)");
  if (o.repos.length === 0 || !o.repos.every((r) => REPO_RE.test(r)))
    throw new TypeError("createDraftPrTool: repos must list owner/name entries; none is not 'any'");
  const repos = new Set(o.repos.map(lower));

  let api: URL;
  try {
    api = new URL(o.apiBase ?? "https://api.github.com");
  } catch {
    throw new TypeError("createDraftPrTool: apiBase is not a URL");
  }
  if (api.protocol !== "https:" || api.username || api.password || api.search || api.hash)
    throw new TypeError("createDraftPrTool: apiBase must be a plain https URL");
  const apiBase = api.toString().replace(/\/+$/, "");

  return {
    executor: "local",
    // The answer comes from outside the trust boundary; the runner taints the run (as `gh` does).
    untrusted: true,
    spec: {
      name: DRAFT_PR_TOOL,
      description:
        "Open a DRAFT pull request on GitHub. It cannot merge, mark a pull request ready for " +
        "review or deploy; a person does those. Each call is a recorded external write.",
      inputSchema: jsonSchema(Args),
      actionClass: DRAFT_PR_CLASS,
    },
    async execute(raw, ctx): Promise<ToolExecResult> {
      try {
        const a = parseArgs(Args, raw);
        if (!repos.has(lower(a.repo)))
          throw new ToolInputError(`pull requests are not allowed in ${a.repo}`);
        if (a.head === a.base) throw new ToolInputError("head and base must differ");
        // The gateway consumes a receipt for this exact call before it lets us run. Refuse if it
        // says allow without one.
        if (!ctx.receiptId)
          return {
            content: `${DRAFT_PR_TOOL} needs a gateway receipt for this exact call`,
            isError: true,
          };
        const allowedHosts = ctx.constraints.hosts;
        if (allowedHosts && !hostAllowed(allowedHosts, api.hostname))
          return { content: `the grant does not allow ${api.hostname}`, isError: true };

        const req: EgressRequest = {
          method: "POST",
          url: `${apiBase}/repos/${a.repo}/pulls`,
          headers: {
            accept: "application/vnd.github+json",
            "content-type": "application/json",
            "x-github-api-version": "2022-11-28",
          },
          // `draft` is fixed here. It is not an argument and cannot be one.
          body: JSON.stringify({
            title: a.title,
            head: a.head,
            base: a.base,
            ...(a.body ? { body: a.body } : {}),
            draft: true,
          }),
          auth: { handle: credential.data, scheme: "bearer" },
          timeoutMs: o.timeoutMs ?? 30_000,
        };
        const token = typeof o.token === "function" ? await o.token(ctx) : o.token;

        let res: EgressResponse;
        try {
          res = await o.egress.fetch(req, token);
        } catch (e) {
          // Egress errors are fixed text from vaultd; clip anyway.
          return {
            content: `could not reach GitHub: ${clip(oneLine(e instanceof Error ? e.message : "egress failed"), 200)}`,
            isError: true,
          };
        }
        return interpret(res);
      } catch (e) {
        if (e instanceof ToolInputError) return { content: e.message, isError: true };
        throw e;
      }
    },
  };
}

function interpret(res: EgressResponse): ToolExecResult {
  const taint = res.taint;
  const fail = (content: string): ToolExecResult => ({ content, isError: true, taint });

  if (res.status !== 201) {
    let detail = "";
    try {
      const j = JSON.parse(res.body) as { message?: unknown; errors?: unknown };
      if (typeof j.message === "string") detail = clip(oneLine(j.message), 200);
      const first = Array.isArray(j.errors) ? (j.errors[0] as { message?: unknown }) : undefined;
      if (first && typeof first.message === "string")
        detail += ` (${clip(oneLine(first.message), 200)})`;
    } catch {
      // not JSON: say nothing about the body
    }
    const why =
      res.status === 401 || res.status === 403
        ? "GitHub refused the credential"
        : res.status === 404
          ? "repository or branch not found, or not visible to the credential"
          : res.status === 422
            ? "GitHub rejected the pull request"
            : `GitHub answered HTTP ${res.status}`;
    return fail(detail ? `${why}: ${detail}` : why);
  }

  let created: z.infer<typeof Created>;
  try {
    created = Created.parse(JSON.parse(res.body));
  } catch {
    return fail("GitHub answered 201 but the body was not a pull request; check the repository");
  }
  const url = new URL(created.html_url);
  if (url.protocol !== "https:" || !url.pathname.endsWith(`/pull/${created.number}`))
    return fail("GitHub answered with an unexpected pull request URL; check the repository");
  if (!created.draft)
    return fail(
      `pull request #${created.number} was created but is NOT a draft (${created.html_url}); ` +
        "close it or convert it to a draft by hand",
    );
  return {
    content: JSON.stringify({
      number: created.number,
      url: created.html_url,
      draft: true,
      state: created.state ?? "open",
    }),
    taint,
  };
}
