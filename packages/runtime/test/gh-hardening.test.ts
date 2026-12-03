/**
 * Finding F21 (fourth internal pass). `gh` finds the repository and the current branch by running
 * git in `cwd`, and git runs whatever the repository's config names: `core.fsmonitor` runs on any
 * `git status`, a clean filter runs on a tracked file, `core.hooksPath` runs hooks. The git tool
 * defends with `-c` flags and a scan of the repository's own config. `gh` had neither: its
 * environment carried the bare-repository guard and nothing else, with the user's own global git
 * config and no scan, so a repository that names a program ran it under the gh tool even though
 * the git tool refused the same repository.
 *
 * Now `gh` gets the git tool's checks (git 2.38 or newer, no `.git` in `cwd`, the config scan)
 * and its git children get the git tool's switches through the environment. Creating or commenting
 * also has to name the repository, so the approval says where the write goes instead of leaving
 * gh to choose from the remotes.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  GIT_CHILD_ENV,
  createGhTool,
  minimalEnv,
  nodeCommandRunner,
  type CommandResult,
  type CommandRunner,
} from "../src/index";
import { toolCtx, useTempTree } from "./tool-helpers";

const tree = useTempTree();

let hasGit = true;
try {
  execFileSync("git", ["--version"], { stdio: "ignore" });
} catch {
  hasGit = false;
}

const sh = (args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });

const done = (over: Partial<CommandResult> = {}): CommandResult => ({
  code: 0,
  stdout: "",
  stderr: "",
  timedOut: false,
  truncated: false,
  ...over,
});

interface Seen {
  file: string;
  args: string[];
  env: Record<string, string>;
}

/** A runner that answers git's version and config scans, and gh itself, and remembers each call. */
function ghRunner(
  o: {
    version?: string;
    scan?: Partial<CommandResult>;
    keys?: string[];
  } = {},
) {
  const calls: Seen[] = [];
  const run: CommandRunner = async (file, args, opts) => {
    calls.push({ file, args, env: opts.env });
    if (file === "git" && args[0] === "--version")
      return done({ stdout: `${o.version ?? "git version 2.43.0"}\n` });
    if (file === "git" && args[0] === "config")
      return done({ stdout: [...(o.keys ?? []), ""].join("\0"), ...o.scan });
    return done({ stdout: "ok" });
  };
  const gh = (): Seen[] => calls.filter((c) => c.file === "gh");
  return { run, calls, gh };
}

describe("F21: gh is held to the git tool's rules about the repository it runs in", () => {
  it("refuses a repository whose own config names a program, and gh never runs", async () => {
    const { root } = tree();
    const r = ghRunner({ keys: ["user.name", "core.fsmonitor", "filter.evil.clean"] });
    const out = await createGhTool({ run: r.run }).execute(
      { group: "pr", action: "list" },
      toolCtx([root]),
    );
    expect(out.isError).toBe(true);
    expect(out.content).toBe(
      "refusing to run gh: this repository's own config sets core.fsmonitor, filter.evil.clean, which can run a program, reach another host or change what a push sends",
    );
    expect(r.gh()).toHaveLength(0);
  });

  it("refuses a promisor remote, a mirror remote and an http proxy as well", async () => {
    const { root } = tree();
    for (const key of [
      "extensions.partialclone",
      "remote.origin.promisor",
      "remote.origin.mirror",
      "http.proxy",
      "core.worktree",
    ]) {
      const r = ghRunner({ keys: [key] });
      const out = await createGhTool({ run: r.run }).execute(
        { group: "repo", action: "view", repo: "acme/app" },
        toolCtx([root]),
      );
      expect(out.isError, key).toBe(true);
      expect(out.content, key).toContain(key);
      expect(r.gh(), key).toHaveLength(0);
    }
  });

  it("takes a scan that failed for a refusal, not a clean bill", async () => {
    const { root } = tree();
    const r = ghRunner({ scan: { code: 1, stderr: "fatal: unable to read config" } });
    const out = await createGhTool({ run: r.run }).execute(
      { group: "pr", action: "list" },
      toolCtx([root]),
    );
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/could not read this repository's config/);
    expect(r.gh()).toHaveLength(0);
  });

  it("still works outside a repository, where `--repo` names the target", async () => {
    const { root } = tree();
    const r = ghRunner({
      scan: { code: 128, stderr: "fatal: not a git repository (or any parent)" },
    });
    const out = await createGhTool({ run: r.run }).execute(
      { group: "repo", action: "view", repo: "acme/app" },
      toolCtx([root]),
    );
    expect(out.isError).toBeUndefined();
    expect(r.gh()).toHaveLength(1);
    expect(r.gh()[0]?.args).toEqual(["repo", "view", "--repo", "acme/app"]);
  });

  it("refuses a git older than 2.38, which ignores safe.bareRepository, before anything else", async () => {
    const { root } = tree();
    for (const version of ["git version 2.37.9", "git version 1.8.3.1", "no idea"]) {
      const r = ghRunner({ version });
      const out = await createGhTool({ run: r.run }).execute(
        { group: "pr", action: "list" },
        toolCtx([root]),
      );
      expect(out.isError, version).toBe(true);
      expect(out.content, version).toMatch(/needs git 2\.38 or newer/);
      expect(
        r.calls.map((c) => c.args[0]),
        version,
      ).toEqual(["--version"]);
    }
  });

  it("refuses a cwd with a `.git` segment without running anything", async () => {
    const { root } = tree({ "repo/.git/HEAD": "ref: refs/heads/main\n" });
    const r = ghRunner();
    const out = await createGhTool({ run: r.run }).execute(
      { group: "pr", action: "list", cwd: join(root, "repo", ".git") },
      toolCtx([root]),
    );
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/\.git directory/);
    expect(r.calls).toHaveLength(0);
  });

  it("needs the repository named when it writes, before it runs anything", async () => {
    const { root } = tree();
    for (const args of [
      { group: "pr", action: "create", title: "T" },
      { group: "issue", action: "create", title: "T" },
      { group: "pr", action: "comment", number: 1, body: "x" },
      { group: "issue", action: "comment", number: 1, body: "x" },
    ]) {
      const r = ghRunner();
      const out = await createGhTool({ run: r.run }).execute(
        args,
        toolCtx([root], { receiptId: "rcpt_1" }),
      );
      expect(out.isError, JSON.stringify(args)).toBe(true);
      expect(out.content, JSON.stringify(args)).toMatch(/needs repo \(owner\/name\)/);
      expect(r.calls, JSON.stringify(args)).toHaveLength(0);
    }
  });

  it("gives gh's git children the git tool's switches through the environment", async () => {
    const { root } = tree();
    const r = ghRunner();
    await createGhTool({ run: r.run }).execute({ group: "pr", action: "list" }, toolCtx([root]));
    const env = r.gh()[0]?.env ?? {};
    expect(env).toMatchObject({
      GH_PROMPT_DISABLED: "1",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_LAZY_FETCH: "1",
    });
    // Every config pair is in the environment, and the first is the bare-repository guard.
    const pairs = Object.keys(env)
      .filter((k) => k.startsWith("GIT_CONFIG_KEY_"))
      .map((k) => [env[k], env[k.replace("KEY", "VALUE")]]);
    expect(Number(env.GIT_CONFIG_COUNT)).toBe(pairs.length);
    expect(pairs[0]).toEqual(["safe.bareRepository", "explicit"]);
    expect(pairs).toEqual(
      expect.arrayContaining([
        ["core.hooksPath", "/dev/null"],
        ["core.fsmonitor", "false"],
        ["core.pager", "cat"],
        ["protocol.ext.allow", "never"],
        ["commit.gpgsign", "false"],
        ["gc.auto", "0"],
      ]),
    );
    // gh keeps the real HOME (its own login lives under it), and nothing else of the parent's.
    if (process.env.HOME) expect(env.HOME).toBe(process.env.HOME);
    expect(Object.keys(env)).not.toContain("GH_TOKEN");
  });
});

describe.skipIf(!hasGit)("F21: against real git", () => {
  /** A repository whose config makes `git status` run `touch <marker>` through core.fsmonitor. */
  function repoWithFsmonitor(root: string, marker: string): string {
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    sh(["init", "-q", "-b", "main"], repo);
    writeFileSync(join(repo, "a.txt"), "x\n");
    sh(["add", "a.txt"], repo);
    sh(["-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "-m", "m"], repo);
    sh(["config", "core.fsmonitor", `touch ${marker}`], repo);
    return repo;
  }
  const noUserConfig = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

  it("the control: with only the user's config off, `git status` runs the repository's fsmonitor", () => {
    const { root } = tree();
    const marker = join(root, "control-ran");
    const repo = repoWithFsmonitor(root, marker);
    sh(["status", "--porcelain"], repo, noUserConfig);
    expect(existsSync(marker), "the exploit must be live in this git for the tests below").toBe(
      true,
    );
  });

  it("with the environment gh now gets, `git status` runs nothing the repository names", () => {
    const { root } = tree();
    const marker = join(root, "ran");
    const repo = repoWithFsmonitor(root, marker);
    // The environment of a gh child, replacing the parent's: PATH for git itself, then the switches.
    const env = { ...minimalEnv({ ...GIT_CHILD_ENV }) };
    execFileSync("git", ["status", "--porcelain"], {
      cwd: repo,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(existsSync(marker)).toBe(false);
    // Nor did the fsmonitor hook leave its other files (it is run as `touch <marker> 2 <token>`).
    expect(readdirSync(repo).filter((f) => f !== ".git" && f !== "a.txt")).toEqual([]);
  });

  it("the tool refuses that repository, with real git doing the scan, and gh never starts", async () => {
    const { root } = tree();
    const marker = join(root, "ran-by-tool");
    const repo = repoWithFsmonitor(root, marker);
    const ghCalls: string[][] = [];
    const run: CommandRunner = (file, args, opts) => {
      if (file === "gh") {
        ghCalls.push(args);
        return Promise.resolve(done({ stdout: "ok" }));
      }
      return nodeCommandRunner(file, args, opts);
    };
    const out = await createGhTool({ run }).execute(
      { group: "pr", action: "list", cwd: repo },
      toolCtx([root]),
    );
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/core\.fsmonitor/);
    expect(ghCalls).toHaveLength(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("runs gh in an ordinary repository, which is not a refusal in disguise", async () => {
    const { root } = tree();
    const repo = join(root, "repo");
    mkdirSync(repo);
    sh(["init", "-q", "-b", "main"], repo);
    sh(["remote", "add", "origin", "https://github.com/acme/app.git"], repo);
    const ghCalls: string[][] = [];
    const run: CommandRunner = (file, args, opts) => {
      if (file === "gh") {
        ghCalls.push(args);
        return Promise.resolve(done({ stdout: "ok" }));
      }
      return nodeCommandRunner(file, args, opts);
    };
    const out = await createGhTool({ run }).execute(
      { group: "pr", action: "list", cwd: repo },
      toolCtx([root]),
    );
    expect(out.isError, out.content).toBeUndefined();
    expect(ghCalls).toEqual([["pr", "list"]]);
  });
});
