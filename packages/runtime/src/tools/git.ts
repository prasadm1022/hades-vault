/**
 * `git` tool: one tool, an allowlisted `subcommand`, argv built by us and run with execFile (no
 * shell). Matches vaultd's catalog, which classifies per subcommand (`push` is write-external).
 *
 * A cloned repository is attacker-controlled input, and git will happily run programs named in
 * its config. Defences:
 * - A fixed set of `-c` overrides neutralises hooks, fsmonitor and pagers, and disables signing.
 * - Before running, the repo-local config is scanned (reading config runs nothing). If it names a
 *   program git could execute and that we cannot override (clean/smudge filters, textconv, merge
 *   drivers, credential helpers, ssh command, includes), the call is refused.
 * - `--no-ext-diff --no-textconv` on everything that renders diffs, and GIT_LITERAL_PATHSPECS so a
 *   path such as ":(top)x" is a file name, not a pathspec magic.
 * - Refs, remotes and names are validated; paths go through the PathGuard and come after `--`.
 * - No force flags exist, and `push` takes a named remote and a plain branch name only: never a URL
 *   and never a refspec (`+main` forces, `:main` deletes). `push` also refuses to run unless the
 *   gateway says it consumed a receipt for the call.
 */
import { stat } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { z } from "zod";
import { nodePathFs, PathDeniedError, PathGuard, type PathFs } from "./path";
import { clipOutput, minimalEnv, nodeCommandRunner, type CommandRunner } from "./command";
import {
  jsonSchema,
  parseArgs,
  ToolInputError,
  type LocalTool,
  type ToolExecResult,
} from "./registry";

export const GIT_READ = [
  "status",
  "log",
  "diff",
  "show",
  "blame",
  "rev-parse",
  "ls-files",
  "branch-list",
] as const;
export const GIT_LOCAL = ["add", "commit", "switch", "branch", "tag", "init", "mv", "rm"] as const;
export const GIT_EXTERNAL = ["push"] as const;
export const GIT_SUBCOMMANDS = [...GIT_READ, ...GIT_LOCAL, ...GIT_EXTERNAL] as const;
export type GitSubcommand = (typeof GIT_SUBCOMMANDS)[number];

const REF_RE = /^[A-Za-z0-9._/@{}~^:,+=-]{1,200}$/;
const NAME_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const REMOTE_RE = /^[A-Za-z0-9._-]{1,100}$/;

const ref = z
  .string()
  .regex(REF_RE, "invalid ref")
  .refine((s) => !s.startsWith("-"), "ref must not start with '-'");
/** A plain branch or tag name, by the rules of `git check-ref-format`: it cannot be a flag or a path. */
const isPlainName = (s: string): boolean =>
  !s.startsWith("-") &&
  !s.startsWith("/") &&
  !s.endsWith("/") &&
  !s.endsWith(".") &&
  !s.endsWith(".lock") &&
  !s.includes("..") &&
  !s.includes("//") &&
  !s.split("/").some((part) => part.startsWith("."));
const name = z.string().regex(NAME_RE, "invalid name").refine(isPlainName, "invalid name");

const Args = z.object({
  subcommand: z.enum(GIT_SUBCOMMANDS),
  cwd: z
    .string()
    .optional()
    .describe("Repository directory; defaults to the first workspace root."),
  paths: z
    .array(z.string().min(1))
    .max(200)
    .optional()
    .describe("Files, relative to cwd (or absolute). Must stay inside the repository directory."),
  ref: ref.optional().describe("Revision, e.g. HEAD~1 or main..feature."),
  name: name.optional().describe("Branch or tag name (branch, switch, tag)."),
  message: z.string().min(1).max(10_000).optional().describe("Commit or tag message."),
  maxCount: z.int().min(1).max(200).optional().describe("log: number of commits (default 20)."),
  staged: z.boolean().optional().describe("diff: compare the index with HEAD."),
  create: z.boolean().optional().describe("switch: create the branch."),
  remote: z
    .string()
    .regex(REMOTE_RE)
    .refine((s) => !s.startsWith("-"))
    .optional()
    .describe("push: a named remote."),
  // A plain branch name, not a refspec: "+main" would force-push and ":main" would delete a branch.
  branch: name.optional().describe("push: branch to push."),
  setUpstream: z.boolean().optional().describe("push: set the upstream."),
});
type GitArgs = z.infer<typeof Args>;

/** Config keys in a repository's own config that git could turn into program execution. */
const DANGEROUS_LOCAL_KEY =
  /^(core\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy)|sequence\.editor|gpg\.(.+\.)?program|credential\.(.+\.)?helper|filter\..+\.(clean|smudge|process)|diff\..+\.(command|textconv)|merge\..+\.(driver|recursivedriver)|remote\..+\.(receivepack|uploadpack|vcs)|include\..+|includeif\..+)$/i;

export function dangerousConfigKeys(names: readonly string[]): string[] {
  return names.filter((k) => DANGEROUS_LOCAL_KEY.test(k));
}

/** Always-on overrides. These beat anything in repo, user or system config. */
const HARDENING = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.pager=cat",
  "core.quotepath=false",
  "protocol.ext.allow=never",
  "commit.gpgsign=false",
  "tag.gpgsign=false",
  "gc.auto=0",
  "maintenance.auto=false",
  "color.ui=false",
  "advice.detachedHead=false",
];

export interface GitToolOptions {
  run?: CommandRunner;
  pathFs?: PathFs;
  /** Identity used for commits and annotated tags. */
  identity?: { name: string; email: string };
  timeoutMs?: number;
  maxOutputChars?: number;
  /** Treat output (commit messages, diffs of others' work) as untrusted. Default false, as in the catalog. */
  untrustedOutput?: boolean;
  /** Forwarded to push only: lets git use the user's ssh agent. Never read from the model. */
  forwardSshAuthSock?: boolean;
}

export function createGitTool(o: GitToolOptions = {}): LocalTool {
  const run = o.run ?? nodeCommandRunner;
  const identity = o.identity ?? { name: "Hades Agent", email: "agent@hades.invalid" };
  const timeoutMs = o.timeoutMs ?? 60_000;
  const maxChars = o.maxOutputChars ?? 100_000;

  return {
    executor: "local",
    ...(o.untrustedOutput ? { untrusted: true } : {}),
    spec: {
      name: "git",
      description:
        "Run an allowlisted git subcommand in a workspace repository. Read: " +
        `${GIT_READ.join(", ")}. Local writes: ${GIT_LOCAL.join(", ")}. push needs approval. No force options exist.`,
      inputSchema: jsonSchema(Args),
      actionClass: "write-external",
    },
    async execute(raw, ctx): Promise<ToolExecResult> {
      try {
        const a = parseArgs(Args, raw);
        const guard = await PathGuard.create(ctx.constraints.roots, o.pathFs ?? nodePathFs);
        const cwd = await guard.resolve(a.cwd ?? guard.roots[0]);
        if (!cwd.exists || !(await stat(cwd.real)).isDirectory())
          throw new ToolInputError("cwd is not a directory");

        // Paths: inside the roots (symlink-safe) and inside cwd, passed to git relative to cwd.
        const pathspecs: string[] = [];
        for (const p of a.paths ?? []) {
          // Relative paths are taken from `cwd`, as with git itself. The text is joined, not
          // normalised, so a `..` in it is still seen (and refused) by the guard.
          const r = await guard.resolve(isAbsolute(p) ? p : `${cwd.real}/${p}`);
          const rel = relative(cwd.real, r.real);
          if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\"))
            throw new PathDeniedError("path is outside the repository directory");
          pathspecs.push(rel === "" ? "." : rel);
        }

        const argv = buildGitArgs(a, pathspecs);
        const isRead = (GIT_READ as readonly string[]).includes(a.subcommand);

        // Defence in depth: the gateway already classifies push as write-external and consumes a
        // receipt for it. If it ever allowed a push without one, this tool still refuses.
        if ((GIT_EXTERNAL as readonly string[]).includes(a.subcommand) && !ctx.receiptId)
          return {
            content: `git ${a.subcommand} needs a human-approved receipt for this exact call`,
            isError: true,
          };

        if (a.subcommand !== "init") {
          const keys = await localConfigKeys(run, cwd.real, guard.roots[0] as string);
          const bad = [...new Set(dangerousConfigKeys(keys))];
          if (bad.length)
            return {
              content: `refusing to run git: this repository's own config sets ${bad.slice(0, 5).join(", ")}, which can run programs`,
              isError: true,
            };
        }

        const needsIdentity =
          a.subcommand === "commit" || (a.subcommand === "tag" && a.message !== undefined);
        const cfg = [
          ...HARDENING,
          ...(needsIdentity ? [`user.name=${identity.name}`, `user.email=${identity.email}`] : []),
        ];
        const full = [...cfg.flatMap((c) => ["-c", c]), ...argv];
        const env = minimalEnv({
          GIT_TERMINAL_PROMPT: "0",
          GIT_LITERAL_PATHSPECS: "1",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CEILING_DIRECTORIES: parentOf(guard.roots[0] as string),
          ...(isRead ? { GIT_OPTIONAL_LOCKS: "0" } : {}),
          ...(a.subcommand === "push" && o.forwardSshAuthSock && process.env.SSH_AUTH_SOCK
            ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK }
            : {}),
        });
        const res = await run("git", full, {
          cwd: cwd.real,
          env,
          timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          signal: ctx.signal,
        });
        if (res.timedOut)
          return { content: `git ${a.subcommand} timed out after ${timeoutMs} ms`, isError: true };
        const out = clipOutput(res.stdout, maxChars);
        if (res.code !== 0)
          return {
            content: clipOutput(
              `git ${a.subcommand} failed (exit ${res.code}): ${res.stderr.trim() || out}`,
              maxChars,
            ),
            isError: true,
          };
        return { content: out.trim() === "" ? res.stderr.trim() || "(no output)" : out };
      } catch (e) {
        if (e instanceof PathDeniedError || e instanceof ToolInputError)
          return { content: e.message, isError: true };
        throw e;
      }
    },
  };
}

const parentOf = (p: string): string => p.replace(/\/+$/, "").replace(/\/[^/]*$/, "") || "/";

/** Names of keys in the repository's own config. Reading config never executes anything. */
async function localConfigKeys(
  run: CommandRunner,
  cwd: string,
  firstRoot: string,
): Promise<string[]> {
  const env = minimalEnv({
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: parentOf(firstRoot),
  });
  const keys: string[] = [];
  for (const scope of ["--local", "--worktree"]) {
    const r = await run("git", ["config", scope, "--list", "--name-only", "-z"], {
      cwd,
      env,
      timeoutMs: 10_000,
      maxBuffer: 1024 * 1024,
    });
    if (r.code === 0) keys.push(...r.stdout.split("\0").filter(Boolean));
    else if (scope === "--local" && /not a git repository/i.test(r.stderr))
      throw new ToolInputError("not a git repository");
  }
  return keys;
}

export function buildGitArgs(a: GitArgs, pathspecs: string[]): string[] {
  const need = (v: unknown, what: string): void => {
    if (v === undefined || (Array.isArray(v) && v.length === 0))
      throw new ToolInputError(`${a.subcommand} needs ${what}`);
  };
  const withPaths = pathspecs.length ? ["--", ...pathspecs] : [];
  switch (a.subcommand) {
    case "status":
      return ["status", "--porcelain=v1", "--branch", ...withPaths];
    case "log":
      return [
        "log",
        `--max-count=${a.maxCount ?? 20}`,
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--date=short",
        "--format=%h %ad %an %s",
        ...(a.ref ? [a.ref] : []),
        ...withPaths,
      ];
    case "diff":
      return [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        ...(a.staged ? ["--cached"] : []),
        ...(a.ref ? [a.ref] : []),
        ...withPaths,
      ];
    case "show":
      return [
        "show",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        a.ref ?? "HEAD",
        ...withPaths,
      ];
    case "blame":
      need(pathspecs.length === 1 ? true : undefined, "exactly one path");
      return ["blame", "--no-textconv", ...(a.ref ? [a.ref] : []), "--", pathspecs[0] as string];
    case "rev-parse":
      return ["rev-parse", "--verify", a.ref ?? "HEAD"];
    case "ls-files":
      return ["ls-files", ...withPaths];
    case "branch-list":
      return ["branch", "--list", "--all", "--no-color"];
    case "add":
      need(pathspecs, "at least one path");
      return ["add", ...withPaths];
    case "commit":
      need(a.message, "a message");
      return ["commit", "--no-verify", "--no-gpg-sign", "-m", a.message as string];
    case "switch":
      need(a.name, "a branch name");
      return a.create
        ? ["switch", "-c", a.name as string, ...(a.ref ? [a.ref] : [])]
        : ["switch", a.name as string];
    case "branch":
      need(a.name, "a branch name");
      return ["branch", a.name as string, ...(a.ref ? [a.ref] : [])];
    case "tag":
      need(a.name, "a tag name");
      return a.message
        ? ["tag", "-a", a.name as string, "-m", a.message, ...(a.ref ? [a.ref] : [])]
        : ["tag", a.name as string, ...(a.ref ? [a.ref] : [])];
    case "init":
      return ["init"];
    case "mv":
      need(pathspecs.length === 2 ? true : undefined, "exactly two paths (source, destination)");
      return ["mv", "--", ...pathspecs];
    case "rm":
      need(pathspecs, "at least one path");
      return ["rm", ...withPaths];
    case "push":
      if (a.branch && !a.remote)
        throw new ToolInputError("push: give a remote together with a branch");
      return [
        "push",
        ...(a.setUpstream ? ["--set-upstream"] : []),
        ...(a.remote ? [a.remote] : []),
        ...(a.branch ? [a.branch] : []),
      ];
  }
}
