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
 *   gateway says it consumed a receipt for the call. Both are required, and the tool sends the
 *   one refspec `refs/heads/<branch>:refs/heads/<branch>` (F20). A bare branch name is not safe:
 *   git takes its destination, and the `+` that forces it, from a matching `remote.<name>.push`,
 *   so `+refs/heads/*:refs/heads/*` in the repository's config turned `git push origin main` into
 *   a force-push. A full `src:dst` takes nothing from config, and git refuses it together with
 *   `remote.<name>.mirror`, which the config scan refuses as well. `--no-follow-tags` and
 *   `--recurse-submodules=no` keep tags and submodule pushes out of it.
 * - The receipt must bind where the push goes, not only the remote's name (finding F6). Before the
 *   gateway sees a push, `gatewayName` asks git for the remote's effective push URL
 *   (`git remote get-url --push`) and puts it in the call as `remoteUrl`, so the receipt's
 *   argument hash covers it and vaultd can check its host against the grant. `execute` resolves it
 *   again and refuses if it changed or was never bound. Git runs with no global or system config
 *   and no HOME, so no credential helper, `.netrc` or `url.*.insteadOf` of the user's is in play,
 *   and a repository that sets `url.*.insteadOf` itself is refused.
 * - F15: git finds a bare repository by its layout (HEAD, objects, refs, config), not only under
 *   `.git`, and the file tools can write all of those names. A directory the model built that way
 *   could carry a config with remotes, extra `pushurl`s or program keys. Every git call therefore
 *   runs with `safe.bareRepository=explicit` (set through GIT_CONFIG_COUNT, so it also reaches the
 *   URL lookup and the config scan), and the tool refuses to run on a git older than 2.38, which
 *   would ignore the setting. The push URL is read with `--all` and must be exactly one: git pushes
 *   to every `pushurl` (or every `url`), so binding only the first would hide the others.
 * - F20: `git mv` renames on disk before it checks the index, so `git mv -- evil sub/.git` moved a
 *   directory the model had written (HEAD, config, refs, objects) into place as a repository
 *   inside the workspace even though git then printed "invalid path". Its config could point a
 *   promisor remote at any URL (a read-only `git log` then fetched from it) or turn on mirror
 *   pushes. The tool refuses any `cwd` or path with a `.git` segment (`hasGitSegment`, which also
 *   covers `git~1`, trailing dots and spaces, and the zero-width characters HFS+ ignores), the
 *   config scan refuses `extensions.partialclone`, promisor and mirror remotes, `core.worktree`,
 *   `http.*`, `protocol.*` and the push keys that widen a push, and git runs with
 *   `GIT_NO_LAZY_FETCH` so a promisor remote that slips through still fetches nothing.
 * - F16: for a push to a local path, git starts `receive-pack` inside the target and drops our
 *   `-c` overrides on the way, so the target's own config applies there (`core.alternateRefsCommand`
 *   runs a shell command). Local targets are off unless the operator sets `allowLocalPush`, and even
 *   then the target's config may hold only keys from a short allowlist, with no alternates and no
 *   executable hook.
 */
import { lstat, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { hasGitSegment, nodePathFs, PathDeniedError, PathGuard, type PathFs } from "./path";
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

/**
 * Config keys in a repository's own config that this tool will not run under: those that make git
 * execute a program we cannot override with `-c`, reach a host the receipt did not name, move the
 * work tree out of the roots, or widen what a push sends. A file the model wrote can never get
 * here (F20), but a repository the operator points the tool at may have been made by someone else.
 */
const DANGEROUS_LOCAL_KEY = new RegExp(
  "^(" +
    [
      // Programs
      "core\\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand)",
      "sequence\\.editor",
      "gpg\\.(.+\\.)?program",
      "credential\\.(.+\\.)?helper",
      "filter\\..+\\.(clean|smudge|process)",
      "diff\\.external",
      "diff\\..+\\.(command|textconv)",
      "merge\\..+\\.(driver|recursivedriver)",
      "pager\\..+",
      "uploadpack\\.packobjectshook",
      "receive\\.procreceiverefs",
      "submodule\\..+\\.update",
      "submodule\\.recurse",
      // Other hosts: a promisor remote makes read-only commands fetch (F20); a proxy or transport
      // setting changes where and how a push travels.
      "extensions\\.partialclone",
      "remote\\..+\\.(receivepack|uploadpack|vcs|promisor|partialclonefilter|proxy|proxyauthmethod)",
      "url\\..+\\.(pushinsteadof|insteadof)",
      "http\\..+",
      "protocol\\..+",
      // Where the work tree is, and what a push sends
      "core\\.worktree",
      "remote\\..+\\.mirror",
      "push\\.(followtags|recursesubmodules|pushoption|gpgsign)",
      // Includes pull in files this scan does not read
      "include\\..+",
      "includeif\\..+",
    ].join("|") +
    ")$",
  "i",
);

export function dangerousConfigKeys(names: readonly string[]): string[] {
  return names.filter((k) => DANGEROUS_LOCAL_KEY.test(k));
}

// eslint-disable-next-line no-control-regex -- rejecting control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]/;
const NETWORK_SCHEMES = new Set(["https", "http", "ssh", "git", "git+ssh", "ssh+git"]);

/** Where a push URL leads. Anything else (`ext::`, `ftp:`, a relative path, credentials) is refused. */
export type PushTarget =
  { kind: "network"; host: string; ssh: boolean } | { kind: "local"; path: string };

export function parsePushUrl(url: string): PushTarget | undefined {
  if (url.length === 0 || url.length > 2048 || CONTROL.test(url)) return undefined;
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url);
  if (m) {
    const scheme = (m[1] as string).toLowerCase();
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return undefined;
    }
    // `https:///x` has an empty authority; the URL parser would quietly read `x` as the host.
    if (scheme !== "file" && url.slice(m[0].length).startsWith("/")) return undefined;
    if (scheme === "file") {
      if (u.hostname !== "") return undefined;
      try {
        return { kind: "local", path: decodeURIComponent(u.pathname) };
      } catch {
        return undefined;
      }
    }
    // A password in a URL is a secret the runtime must not carry into a call, a card or a log.
    if (!NETWORK_SCHEMES.has(scheme) || u.password !== "" || u.hostname === "") return undefined;
    return { kind: "network", host: u.hostname.toLowerCase(), ssh: scheme.includes("ssh") };
  }
  if (url.startsWith("/")) return { kind: "local", path: url };
  // `host:path` and `user@host:path`, which git reads as ssh. `ext::` is a transport helper, not a host.
  const scp = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9][A-Za-z0-9.-]*):(?![:/]\/|:)(.+)$/.exec(url);
  const host = scp?.[1];
  return host ? { kind: "network", host: host.toLowerCase(), ssh: true } : undefined;
}

/** An exact host name or `*.suffix`, as grants spell them. */
const hostGranted = (hosts: readonly string[], host: string): boolean =>
  hosts.some((p) => {
    const pat = p.trim().toLowerCase().replace(/\.$/, "");
    return pat.startsWith("*.") ? host.endsWith(pat.slice(1)) : pat === host;
  });

/**
 * The URL git would push this remote to (`git remote get-url --push --all`), or undefined. Reading
 * config runs nothing. Global and system config are off, so only the repository's own `url` and
 * `pushurl` count, and its `insteadOf` rewrites are refused elsewhere.
 *
 * `git push` sends to EVERY push URL of a remote (every `pushurl`, or every `url` when there is no
 * `pushurl`), while `get-url --push` alone prints only the first (finding F15). So all of them are
 * listed, and a remote with more than one is not a remote this tool pushes to: the receipt binds
 * one URL, and that has to be the whole destination.
 */
async function resolvePushUrl(
  run: CommandRunner,
  cwd: string,
  remote: string,
  ceiling?: string,
): Promise<string | undefined> {
  const r = await run("git", ["remote", "get-url", "--push", "--all", remote], {
    cwd,
    env: minimalEnv({ ...CONFIG_OFF, ...(ceiling ? { GIT_CEILING_DIRECTORIES: ceiling } : {}) }),
    timeoutMs: 10_000,
    maxBuffer: 64 * 1024,
  });
  if (r.code !== 0) return undefined;
  const urls = r.stdout.split("\n").filter((l) => l.trim() !== "");
  const url = urls.length === 1 ? (urls[0] as string).trim() : "";
  return url !== "" && !CONTROL.test(url) ? url : undefined;
}

/**
 * Nothing of the user's reaches git: no global or system config, and HOME points nowhere.
 * `safe.bareRepository=explicit` (F15) makes git refuse to treat a directory as a bare repository
 * just because it has the right files in it; this tool only works in working trees, and the file
 * tools can write `HEAD`, `refs/` and `config` anywhere inside the roots. It rides in the
 * environment, not in argv, so the URL lookup and the config scan carry it too. Git older than
 * 2.38 ignores the key, so `gitHonoursBareGuard` refuses such a git before anything runs.
 */
export const BARE_GUARD_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "safe.bareRepository",
  GIT_CONFIG_VALUE_0: "explicit",
};

const CONFIG_OFF = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  HOME: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  // A promisor remote (`extensions.partialclone`) makes git fetch a missing object from the
  // network even for `git log`. The config scan refuses such a repository; this is the second
  // lock, honoured by git 2.44 and newer (F20).
  GIT_NO_LAZY_FETCH: "1",
  ...BARE_GUARD_ENV,
};

/** `safe.bareRepository` arrived in git 2.38; an older git would silently ignore it. */
export const MIN_GIT: readonly [number, number] = [2, 38];

export async function gitHonoursBareGuard(run: CommandRunner, cwd: string): Promise<boolean> {
  const r = await run("git", ["--version"], {
    cwd,
    env: minimalEnv({ ...CONFIG_OFF }),
    timeoutMs: 10_000,
    maxBuffer: 4 * 1024,
  });
  const m = r.code === 0 ? /git version (\d+)\.(\d+)/.exec(r.stdout) : null;
  if (!m) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > MIN_GIT[0] || (major === MIN_GIT[0] && minor >= MIN_GIT[1]);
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

/**
 * The same switches as `HARDENING` and the bare-repository guard, as environment, for a tool that
 * runs git as a child it cannot pass `-c` to (gh, F21). Command-scope config beats the
 * repository's own, and every git child inherits it. The user's global and system config are off
 * (no credential helper, no `url.*.insteadOf`), prompts are off and nothing fetches lazily. HOME
 * is not touched here: gh needs its own config directory under it.
 */
export const GIT_CHILD_ENV: Readonly<Record<string, string>> = (() => {
  const pairs: Array<[string, string]> = [
    ["safe.bareRepository", "explicit"],
    ...HARDENING.map((kv): [string, string] => {
      const i = kv.indexOf("=");
      return [kv.slice(0, i), kv.slice(i + 1)];
    }),
  ];
  const env: Record<string, string> = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_CONFIG_COUNT: String(pairs.length),
  };
  pairs.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return env;
})();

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
  /**
   * Allow `push` to a local path inside the workspace roots (a local bare repository). Off by
   * default (F16): git runs `receive-pack` inside the target with the target's own config, so a
   * target the agent can write to is a way to run a program. When on, the target is checked first
   * (see `localTargetProblem`). Tests and offline demos set it; the CLI does not.
   */
  allowLocalPush?: boolean;
}

export function createGitTool(o: GitToolOptions = {}): LocalTool {
  const run = o.run ?? nodeCommandRunner;
  let guardOk = false; // the version check passes once per tool; a failure is asked again next call
  const identity = o.identity ?? { name: "Hades Agent", email: "agent@hades.invalid" };
  const timeoutMs = o.timeoutMs ?? 60_000;
  const maxChars = o.maxOutputChars ?? 100_000;

  return {
    executor: "local",
    ...(o.untrustedOutput ? { untrusted: true } : {}),
    // The loop sends this same `args` object to the gateway and then to `execute`, so completing
    // it here puts `remoteUrl` in the call the receipt is bound to. See `bindPushRemote`.
    gatewayName: async (args) => {
      await bindPushRemote(run, args);
      return "git";
    },
    spec: {
      name: "git",
      description:
        "Run an allowlisted git subcommand in a workspace repository. Read: " +
        `${GIT_READ.join(", ")}. Local writes: ${GIT_LOCAL.join(", ")}. No force options exist. ` +
        "No path or cwd may contain a .git directory. push is an external write. It needs a named " +
        "remote, a branch and an absolute cwd, and sends exactly refs/heads/<branch>:refs/heads/<branch> " +
        "(no force, no delete, no tags, no submodules). The tool resolves " +
        "the remote's push URL itself (git remote get-url --push) and the call carries it as remoteUrl, " +
        "so the receipt covers the URL, not only the remote's name. vaultd refuses the push unless the " +
        "grant names the URL's host. The tool refuses a remote with more than one push URL, a URL that " +
        "changed after approval, URLs with credentials, local-path remotes (unless the operator turned " +
        "them on), a repository whose own config sets keys that run programs, redirect hosts or widen " +
        "a push (url.*.insteadOf, mirror, promisor remotes, http.*), and bare repositories; it runs " +
        "git with no global or system config and no HOME.",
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
        // F20: nothing runs from, or reaches into, a `.git` directory. `git mv` renames on disk
        // before it checks the index, so a destination of `sub/.git` would plant a repository.
        if (hasGitSegment(a.cwd ?? "") || hasGitSegment(cwd.rel))
          throw new PathDeniedError(GIT_DIR_MSG);

        // Paths: inside the roots (symlink-safe) and inside cwd, passed to git relative to cwd.
        const pathspecs: string[] = [];
        for (const p of a.paths ?? []) {
          // Checked as written and again as resolved: the resolved form keeps a `.git` that sat
          // behind a symlink or a not-yet-existing tail, and the written form keeps one that
          // resolution folded away.
          if (hasGitSegment(p)) throw new PathDeniedError(GIT_DIR_MSG);
          // Relative paths are taken from `cwd`, as with git itself. The text is joined, not
          // normalised, so a `..` in it is still seen (and refused) by the guard.
          const r = await guard.resolve(isAbsolute(p) ? p : `${cwd.real}/${p}`);
          const rel = relative(cwd.real, r.real);
          if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\"))
            throw new PathDeniedError("path is outside the repository directory");
          if (hasGitSegment(r.rel) || hasGitSegment(rel)) throw new PathDeniedError(GIT_DIR_MSG);
          pathspecs.push(rel === "" ? "." : rel);
        }

        const argv = buildGitArgs(a, pathspecs);
        const isRead = (GIT_READ as readonly string[]).includes(a.subcommand);

        // Defence in depth: the gateway already classifies push as write-external and consumes a
        // receipt for it. If it ever allowed a push without one, this tool still refuses.
        const isPush = (GIT_EXTERNAL as readonly string[]).includes(a.subcommand);
        if (isPush && !ctx.receiptId)
          return {
            content: `git ${a.subcommand} needs a human-approved receipt for this exact call`,
            isError: true,
          };

        if (!guardOk) guardOk = await gitHonoursBareGuard(run, cwd.real);
        if (!guardOk)
          return {
            content: `refusing to run git: this tool needs git ${MIN_GIT.join(".")} or newer (safe.bareRepository), and could not confirm it`,
            isError: true,
          };

        if (a.subcommand !== "init") {
          const why = await repoConfigRefusal(run, cwd.real, guard.roots[0] as string);
          if (why !== undefined) return { content: `refusing to run git: ${why}`, isError: true };
        }

        // F6: where the push goes was bound into the receipt; check it is still where it goes.
        let sshPush = false;
        if (isPush) {
          if (!a.remote) throw new ToolInputError("push needs a named remote");
          const bound = typeof raw.remoteUrl === "string" ? raw.remoteUrl : undefined;
          const current = await resolvePushUrl(
            run,
            cwd.real,
            a.remote,
            parentOf(guard.roots[0] as string),
          );
          if (bound === undefined || current === undefined || bound !== current)
            return {
              content:
                "refusing to push: the remote's push URL was not bound to this approval, or it has changed since",
              isError: true,
            };
          const target = parsePushUrl(current);
          if (!target)
            return {
              content:
                "refusing to push: that remote URL is not one this tool pushes to (credentials, ext::, a relative path, an unknown scheme)",
              isError: true,
            };
          if (target.kind === "local") {
            // A local remote is a write into the filesystem: it must stay inside the granted roots,
            // and git runs the target's own config there (F16), so it is off unless the operator
            // opted in and the target's files pass `localTargetProblem`.
            if (o.allowLocalPush !== true)
              return {
                content:
                  "refusing to push: pushing to a local path is turned off (the target's own config would run inside git)",
                isError: true,
              };
            const t = await guard.resolve(target.path);
            const problem = await localTargetProblem(run, cwd.real, t);
            if (problem !== undefined)
              return { content: `refusing to push: ${problem}`, isError: true };
          } else {
            const hosts = ctx.constraints.hosts;
            if (!hosts || !hostGranted(hosts, target.host))
              return {
                content: `refusing to push: the grant does not allow the host ${target.host}`,
                isError: true,
              };
            sshPush = target.ssh;
          }
        }

        const needsIdentity =
          a.subcommand === "commit" || (a.subcommand === "tag" && a.message !== undefined);
        const cfg = [
          ...HARDENING,
          ...(needsIdentity ? [`user.name=${identity.name}`, `user.email=${identity.email}`] : []),
        ];
        const full = [...cfg.flatMap((c) => ["-c", c]), ...argv];
        // ssh needs HOME for known_hosts, so an ssh push the operator opted into keeps it; git's
        // own config stays off either way, and https never sees a HOME (no .netrc).
        const keepHome = isPush && sshPush && o.forwardSshAuthSock === true && !!process.env.HOME;
        const env = minimalEnv({
          ...CONFIG_OFF,
          GIT_LITERAL_PATHSPECS: "1",
          GIT_CEILING_DIRECTORIES: parentOf(guard.roots[0] as string),
          ...(keepHome ? { HOME: process.env.HOME as string } : {}),
          ...(isRead ? { GIT_OPTIONAL_LOCKS: "0" } : {}),
          ...(isPush && o.forwardSshAuthSock && process.env.SSH_AUTH_SOCK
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

const GIT_DIR_MSG =
  "paths and cwd may not include a .git directory: it holds the repository's config";

const parentOf = (p: string): string => p.replace(/\/+$/, "").replace(/\/[^/]*$/, "") || "/";

/**
 * Why git must not run in `cwd`, judged by the repository's own config (a sentence), or undefined.
 * Shared with `gh`, whose git children take no `-c`: this scan is what stops a repository from
 * naming a program (a clean or smudge filter, a textconv, a credential helper, an ssh command)
 * that they would run. A directory that is not a repository is fine for `gh` when `notARepoOk`
 * is set, since `gh --repo owner/name` works anywhere. Every other failure to read the config
 * throws, because a scan that did not happen is not a clean one.
 */
export async function repoConfigRefusal(
  run: CommandRunner,
  cwd: string,
  firstRoot: string,
  o: { notARepoOk?: boolean } = {},
): Promise<string | undefined> {
  let keys: string[];
  try {
    keys = await localConfigKeys(run, cwd, firstRoot);
  } catch (e) {
    if (o.notARepoOk && e instanceof ToolInputError && e.message === NOT_A_REPO) return undefined;
    throw e;
  }
  const bad = [...new Set(dangerousConfigKeys(keys))];
  return bad.length
    ? `this repository's own config sets ${bad.slice(0, 5).join(", ")}, which can run a program, reach another host or change what a push sends`
    : undefined;
}

const NOT_A_REPO = "not a git repository";

/** Names of keys in the repository's own config. Reading config never executes anything. */
async function localConfigKeys(
  run: CommandRunner,
  cwd: string,
  firstRoot: string,
): Promise<string[]> {
  const env = minimalEnv({
    ...CONFIG_OFF,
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
    else if (scope === "--local") {
      // The scan is what lets the command run, so a scan that failed is a refusal, not a pass.
      // A bare repository (or a directory laid out like one) reads as "not a repository" under
      // safe.bareRepository=explicit; this tool works in working trees only.
      if (
        /not a git repository|can only be used inside a git repository|not in a git directory/i.test(
          r.stderr,
        )
      )
        throw new ToolInputError(NOT_A_REPO);
      throw new ToolInputError("could not read this repository's config, so git was not run");
    }
  }
  return keys;
}

/** What a local push target's own config may hold: layout and permissions, nothing git could run. */
const TARGET_CONFIG_OK =
  /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)|receive\.(denycurrentbranch|denydeletes|denynonfastforwards|denydeletecurrent)|remote\.[^.]+\.(url|fetch|pushurl)|branch\..+\.(remote|merge))$/i;

/**
 * Why a local path is not a push target this tool will use, or undefined (F16). Git starts
 * `receive-pack` inside the target and hands it none of our `-c` overrides, so whatever the
 * target's config names runs as the user (`core.alternateRefsCommand` is a shell command). The
 * file tools can write the files of a bare repository, so a target inside the roots is not
 * trustworthy by being local. The target must be a plain repository directory (no gitfile or
 * symlink indirection, no alternates), its config must use only keys from `TARGET_CONFIG_OK`
 * (reading a file with `--file` runs nothing), and no hook may be executable.
 */
async function localTargetProblem(
  run: CommandRunner,
  cwd: string,
  target: { real: string; exists: boolean },
): Promise<string | undefined> {
  if (!target.exists) return "the local push target does not exist";
  let gitDir = target.real;
  const dotGit = join(target.real, ".git");
  const dot = await lstat(dotGit).catch(() => undefined);
  if (dot) {
    if (!dot.isDirectory())
      return "the local push target points elsewhere through a .git file or link";
    gitDir = dotGit;
  }
  const isFile = async (p: string): Promise<boolean> =>
    (await lstat(p).catch(() => undefined))?.isFile() === true;
  const isDir = async (p: string): Promise<boolean> =>
    (await lstat(p).catch(() => undefined))?.isDirectory() === true;
  if (
    !(await isFile(join(gitDir, "HEAD"))) ||
    !(await isDir(join(gitDir, "objects"))) ||
    !(await isDir(join(gitDir, "refs")))
  )
    return "the local push target is not a git repository directory";
  for (const extra of ["objects/info/alternates", "commondir", "config.worktree"])
    if (await lstat(join(gitDir, extra)).catch(() => undefined))
      return `the local push target has ${extra}, which redirects where git reads from`;

  const r = await run(
    "git",
    ["config", "--file", join(gitDir, "config"), "--list", "--name-only", "-z"],
    {
      cwd,
      env: minimalEnv({ ...CONFIG_OFF }),
      timeoutMs: 10_000,
      maxBuffer: 1024 * 1024,
    },
  );
  if (r.code !== 0) return "the local push target's config could not be read";
  const bad = [
    ...new Set(
      r.stdout
        .split("\0")
        .filter(Boolean)
        .filter((k) => !TARGET_CONFIG_OK.test(k)),
    ),
  ];
  if (bad.length)
    return `the local push target's config sets ${bad.slice(0, 5).join(", ")}, which git could act on when it receives`;

  const hooks = await readdir(join(gitDir, "hooks"), { withFileTypes: true }).catch(() => []);
  for (const h of hooks) {
    if (h.name.endsWith(".sample")) continue;
    const st = await lstat(join(gitDir, "hooks", h.name)).catch(() => undefined);
    if (st && (st.mode & 0o111) !== 0)
      return `the local push target has an executable hook (${h.name})`;
  }
  return undefined;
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
    case "push": {
      // One explicit, non-forcing `src:dst` refspec (F20). Not the bare name: git would look it up
      // in `remote.<name>.push` and take the `+` from there, which forced a push the receipt
      // named as a plain one. A full refspec takes nothing from config, and git refuses it
      // together with `remote.<name>.mirror`, so the receipt's `remote` and `branch` are the
      // whole of what is sent. Tags and submodules are switched off because `push.followTags`
      // and `push.recurseSubmodules` would add refs and other repositories it never named.
      need(a.remote, "a named remote");
      need(a.branch, "a branch name");
      const ref = `refs/heads/${a.branch as string}`;
      return [
        "push",
        "--no-follow-tags",
        "--recurse-submodules=no",
        ...(a.setUpstream ? ["--set-upstream"] : []),
        a.remote as string,
        `${ref}:${ref}`,
      ];
    }
  }
}

/**
 * Completes a push call before the gateway sees it: `remoteUrl` is the URL git itself reports for
 * the remote, from an absolute `cwd` (the roots are not known yet, so a relative one cannot be
 * resolved). Whatever the model sent as `remoteUrl` is dropped. When the URL cannot be resolved
 * the call goes out without one, and vaultd refuses a push that has none. Never throws.
 */
async function bindPushRemote(run: CommandRunner, args: Record<string, unknown>): Promise<void> {
  try {
    delete args.remoteUrl;
    if (args.subcommand !== "push") return;
    const { remote, cwd } = args;
    if (typeof remote !== "string" || !REMOTE_RE.test(remote) || remote.startsWith("-")) return;
    if (typeof cwd !== "string" || !isAbsolute(cwd) || CONTROL.test(cwd) || cwd.length > 4096)
      return;
    const url = await resolvePushUrl(run, cwd, remote);
    if (url !== undefined) args.remoteUrl = url;
  } catch {
    // Left unbound: the gateway refuses the push.
  }
}
