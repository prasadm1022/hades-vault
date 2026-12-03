/**
 * `gh` tool (GitHub CLI): a fixed table of (group, action) pairs with structured arguments. There
 * is no raw argument passthrough and no `gh api`, `gh auth`, `gh secret` or `gh extension`. The
 * catalog classifies `gh` as write-external with untrusted output, so every call needs a receipt
 * and its output taints the run (issue and PR bodies are written by other people).
 *
 * `gh` runs git itself to find the repository and the current branch, and git runs whatever the
 * repository's config names (F21). So the call is held to the git tool's rules: git 2.38 or
 * newer, no `.git` in `cwd`, the same config scan, and the git children get the same switches as
 * the git tool's `-c` flags through the environment (`GIT_CHILD_ENV`: no hooks, no fsmonitor, no
 * user or system config, no bare-repository guessing, no lazy fetch). Creating or commenting
 * needs `repo`, so the approval names the repository it writes to instead of leaving gh to pick
 * one from the remotes. With prompts off gh is believed not to push a branch for `pr create`
 * (it stops and asks for a pushed branch or `--head`); that is gh's behaviour, not enforced here
 * and not tested against the real gh. A branch is pushed through the git tool and its own receipt.
 */
import { z } from "zod";
import { hasGitSegment, nodePathFs, PathDeniedError, PathGuard, type PathFs } from "./path";
import { clipOutput, minimalEnv, nodeCommandRunner, type CommandRunner } from "./command";
import { GIT_CHILD_ENV, gitHonoursBareGuard, MIN_GIT, repoConfigRefusal } from "./git";
import {
  jsonSchema,
  parseArgs,
  ToolInputError,
  type LocalTool,
  type ToolExecResult,
} from "./registry";

export const GH_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  pr: ["view", "list", "diff", "checks", "status", "create", "comment"],
  issue: ["view", "list", "create", "comment"],
  repo: ["view"],
  run: ["list", "view"],
};

/** Actions that change something on GitHub. The catalog classes every `gh` call `write-external`: vaultd mints and consumes a policy receipt for it, and no human card. */
const GH_WRITES: ReadonlySet<string> = new Set(["create", "comment"]);

const Args = z.object({
  group: z.enum(["pr", "issue", "repo", "run"]),
  action: z.string().max(20),
  number: z.int().positive().optional().describe("PR, issue or run number."),
  title: z.string().max(300).optional(),
  body: z.string().max(60_000).optional(),
  base: z
    .string()
    .regex(/^[A-Za-z0-9._/-]{1,200}$/)
    .optional(),
  head: z
    .string()
    .regex(/^[A-Za-z0-9._/:-]{1,200}$/)
    .optional(),
  limit: z.int().min(1).max(100).optional(),
  repo: z
    .string()
    .regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/)
    .optional()
    .describe("owner/name; defaults to the repository in cwd."),
  cwd: z.string().optional(),
});
type GhArgs = z.infer<typeof Args>;

export interface GhToolOptions {
  run?: CommandRunner;
  pathFs?: PathFs;
  timeoutMs?: number;
  maxOutputChars?: number;
}

export function buildGhArgs(a: GhArgs): string[] {
  const allowed = GH_ACTIONS[a.group] ?? [];
  if (!allowed.includes(a.action))
    throw new ToolInputError(
      `gh ${a.group} ${a.action} is not allowed; allowed: ${allowed.join(", ")}`,
    );
  const argv: string[] = [a.group, a.action];
  const needNumber =
    ["view", "diff", "checks", "comment"].includes(a.action) &&
    !(a.group === "repo" || (a.group === "run" && a.action === "list"));
  if (needNumber && a.number === undefined)
    throw new ToolInputError(`gh ${a.group} ${a.action} needs a number`);
  if (a.number !== undefined && a.group !== "repo") argv.push(String(a.number));
  // The receipt is bound to these arguments, so the repository has to be among them: without it
  // gh reads the target from the remotes of whatever repository `cwd` is.
  if (GH_WRITES.has(a.action) && !a.repo)
    throw new ToolInputError(
      `gh ${a.group} ${a.action} needs repo (owner/name): the approval has to name the repository it writes to`,
    );
  if (a.action === "create") {
    if (!a.title) throw new ToolInputError("create needs a title");
    argv.push("--title", a.title, "--body", a.body ?? "");
    if (a.base) argv.push("--base", a.base);
    if (a.head) argv.push("--head", a.head);
  }
  if (a.action === "comment") {
    if (!a.body) throw new ToolInputError("comment needs a body");
    argv.push("--body", a.body);
  }
  if (a.action === "list" && a.limit) argv.push("--limit", String(a.limit));
  if (a.repo) argv.push("--repo", a.repo);
  return argv;
}

export function createGhTool(o: GhToolOptions = {}): LocalTool {
  const run = o.run ?? nodeCommandRunner;
  const maxChars = o.maxOutputChars ?? 100_000;
  return {
    executor: "local",
    untrusted: true,
    spec: {
      name: "gh",
      description:
        "GitHub CLI for pull requests, issues, repos and workflow runs, through a fixed set of actions. " +
        "Creating or commenting needs repo (owner/name). Push the branch with the git tool first. " +
        "Runs under an automatic policy receipt, not a human approval. Output comes from other people and is untrusted.",
      inputSchema: jsonSchema(Args),
      actionClass: "write-external",
    },
    async execute(raw, ctx): Promise<ToolExecResult> {
      try {
        const a = parseArgs(Args, raw);
        const argv = buildGhArgs(a);
        // Defence in depth: creating or commenting writes to GitHub, and the gateway consumes a
        // receipt for it. Refuse if the gateway allowed it without one.
        if (GH_WRITES.has(a.action) && !ctx.receiptId)
          return {
            content: `gh ${a.group} ${a.action} needs a human-approved receipt for this exact call`,
            isError: true,
          };
        const guard = await PathGuard.create(ctx.constraints.roots, o.pathFs ?? nodePathFs);
        const cwd = await guard.resolve(a.cwd ?? guard.roots[0]);
        if (hasGitSegment(a.cwd ?? "") || hasGitSegment(cwd.rel))
          throw new PathDeniedError("cwd may not include a .git directory");
        // `gh` runs git in `cwd` to find the repository. The git tool's guards apply (F15, F21):
        // a git that honours safe.bareRepository, and a repository whose own config names no
        // program, no other host and nothing that widens a push.
        if (!(await gitHonoursBareGuard(run, cwd.real)))
          return {
            content: `refusing to run gh: it runs git, and this tool needs git ${MIN_GIT.join(".")} or newer (safe.bareRepository), and could not confirm it`,
            isError: true,
          };
        const why = await repoConfigRefusal(run, cwd.real, guard.roots[0] as string, {
          notARepoOk: true,
        });
        if (why !== undefined) return { content: `refusing to run gh: ${why}`, isError: true };
        const env = minimalEnv({
          GH_PROMPT_DISABLED: "1",
          GH_NO_UPDATE_NOTIFIER: "1",
          NO_COLOR: "1",
          ...GIT_CHILD_ENV,
        });
        const res = await run("gh", argv, {
          cwd: cwd.real,
          env,
          timeoutMs: o.timeoutMs ?? 60_000,
          maxBuffer: 4 * 1024 * 1024,
          signal: ctx.signal,
        });
        if (res.timedOut) return { content: "gh timed out", isError: true };
        if (res.code !== 0)
          return {
            content: clipOutput(`gh failed (exit ${res.code}): ${res.stderr.trim()}`, maxChars),
            isError: true,
          };
        return {
          content: clipOutput(res.stdout.trim() || "(no output)", maxChars),
          taint: { tainted: true, sources: [`gh:${a.group}`] },
        };
      } catch (e) {
        if (e instanceof PathDeniedError || e instanceof ToolInputError)
          return { content: e.message, isError: true };
        throw e;
      }
    },
  };
}
