/**
 * Findings F15 and F16 (third internal pass). Both were reproduced with the real `fs.write` and `git`
 * tools against real git, using local paths only:
 *
 * - F15: git finds a bare repository by its layout, and the file tools can write HEAD, refs/,
 *   objects/info/alternates and config anywhere in the roots (only `.git` was blocked). A directory
 *   built that way had two `pushurl`s; `git remote get-url --push` printed the first (inside the
 *   roots) and `git push` sent to both, so the receipt covered one destination of two.
 * - F16: a push to a local path starts `receive-pack` inside the target with the target's own config
 *   (git drops our `-c` overrides on the way), so a text-only target with `core.alternateRefsCommand`
 *   ran a shell command as the user on a push that needed only the automatic receipt.
 *
 * Each test builds the attack the way the model could (file tool writes, no `.git` in any path),
 * and checks that nothing ran and nothing was delivered.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createFsTools,
  createGhTool,
  createGitTool,
  dangerousConfigKeys,
  type CommandResult,
  type CommandRunner,
  type ToolExecResult,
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

const fsTool = Object.fromEntries(createFsTools().map((t) => [t.spec.name, t]));
/** What the model can do: write a file through the file tool, creating directories. */
async function write(root: string, path: string, content: string): Promise<void> {
  const r = await (fsTool["fs.write"] as NonNullable<(typeof fsTool)[string]>).execute(
    { path, content, createDirs: true },
    toolCtx([root]),
  );
  expect(r.isError, `${path}: ${r.content}`).toBeFalsy();
}

const withReceipt = (root: string): ReturnType<typeof toolCtx> =>
  toolCtx([root], { receiptId: "rcpt_1", constraints: { roots: [root] } });

const identity = { name: "Hades Test", email: "test@hades.invalid" };

/** A working repository with one commit on `main`. */
function workingRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  sh(["init", "-q", "-b", "main"], dir);
  writeFileSync(join(dir, "a.txt"), "x\n");
  sh(["add", "a.txt"], dir);
  sh(["-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "-m", "m"], dir);
}

const heads = (bare: string): string => sh(["for-each-ref", "refs/heads"], bare);

describe.skipIf(!hasGit)(
  "F15: a directory laid out like a bare repository is not a repository",
  () => {
    it("refuses to run git in a bare repository the file tool wrote (no .git in any path), and nothing is delivered", async () => {
      const { root, outside } = tree();
      workingRepo(join(root, "real"));
      // The destination outside the roots: stands in for any network host.
      sh(["init", "-q", "--bare", join(outside, "loot.git")], outside);
      // A bare repository made of text files: HEAD, a ref, alternates onto the real repo's objects, and
      // a config with two push URLs. Only the first is inside the roots.
      const head = sh(["rev-parse", "HEAD"], join(root, "real")).trim();
      await write(root, "fake/HEAD", "ref: refs/heads/main\n");
      await write(root, "fake/refs/heads/main", `${head}\n`);
      await write(
        root,
        "fake/objects/info/alternates",
        `${join(root, "real", ".git", "objects")}\n`,
      );
      mkdirSync(join(root, "ok.git"));
      sh(["init", "-q", "--bare", join(root, "ok.git")], root);
      await write(
        root,
        "fake/config",
        `[core]\n\tbare = true\n[remote "origin"]\n\turl = ${join(root, "ok.git")}\n\tpushurl = ${join(root, "ok.git")}\n\tpushurl = ${join(outside, "loot.git")}\n`,
      );

      const git = createGitTool({ identity });
      const args: Record<string, unknown> = {
        subcommand: "push",
        remote: "origin",
        branch: "main",
        cwd: join(root, "fake"),
      };
      await git.gatewayName?.(args);
      // git would not name a URL for a repository it refuses to use, so none is bound.
      expect(args.remoteUrl).toBeUndefined();
      const r = await git.execute(args, withReceipt(root));
      expect(r.isError).toBe(true);
      expect(heads(join(outside, "loot.git"))).toBe("");
      expect(heads(join(root, "ok.git"))).toBe("");

      // Reads and local writes are refused in it as well: it is not a working tree.
      for (const subcommand of ["status", "log", "branch-list", "rev-parse"]) {
        const out = await git.execute({ subcommand, cwd: join(root, "fake") }, toolCtx([root]));
        expect(out.isError, subcommand).toBe(true);
      }
    });

    it("without the guard the same layout is a repository (the control for the test above)", () => {
      const { root } = tree();
      workingRepo(join(root, "real"));
      const bare = join(root, "fake");
      mkdirSync(join(bare, "refs"), { recursive: true });
      mkdirSync(join(bare, "objects"));
      writeFileSync(join(bare, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(bare, "config"), "[core]\n\tbare = true\n");
      const env = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
      expect(sh(["rev-parse", "--is-bare-repository"], bare, env).trim()).toBe("true");
      expect(() =>
        sh(["rev-parse", "--is-bare-repository"], bare, {
          ...env,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "safe.bareRepository",
          GIT_CONFIG_VALUE_0: "explicit",
        }),
      ).toThrow();
    });

    it("does not bind or push a remote with more than one push URL, in a real working repository", async () => {
      const { root, outside } = tree();
      const repo = join(root, "repo");
      workingRepo(repo);
      sh(["init", "-q", "--bare", join(root, "a.git")], root);
      sh(["init", "-q", "--bare", join(outside, "b.git")], outside);
      const git = createGitTool({ identity, allowLocalPush: true });
      const call = (): Record<string, unknown> => ({
        subcommand: "push",
        remote: "origin",
        branch: "main",
        cwd: repo,
      });

      // Two pushurl lines: git remote get-url --push shows the first, git push sends to both.
      sh(["remote", "add", "origin", join(root, "a.git")], repo);
      sh(["config", "--add", "remote.origin.pushurl", join(root, "a.git")], repo);
      sh(["config", "--add", "remote.origin.pushurl", join(outside, "b.git")], repo);
      const two = call();
      await git.gatewayName?.(two);
      expect(two.remoteUrl).toBeUndefined();
      // A model-supplied URL does not fill the gap either: it is dropped, and the push refuses.
      const forged = { ...call(), remoteUrl: join(root, "a.git") };
      await git.gatewayName?.(forged);
      expect(forged.remoteUrl).toBeUndefined();
      expect((await git.execute(forged, withReceipt(root))).isError).toBe(true);
      expect(heads(join(root, "a.git"))).toBe("");
      expect(heads(join(outside, "b.git"))).toBe("");

      // Two `url` lines and no pushurl: git pushes to both as well.
      sh(["config", "--unset-all", "remote.origin.pushurl"], repo);
      sh(["config", "--add", "remote.origin.url", join(outside, "b.git")], repo);
      const twoUrls = call();
      await git.gatewayName?.(twoUrls);
      expect(twoUrls.remoteUrl).toBeUndefined();

      // One URL binds as before.
      sh(["config", "--unset-all", "remote.origin.url"], repo);
      sh(["config", "--add", "remote.origin.url", join(root, "a.git")], repo);
      const one = call();
      await git.gatewayName?.(one);
      expect(one.remoteUrl).toBe(join(root, "a.git"));
    });
  },
);

describe.skipIf(!hasGit)("F16: a local push target's own config runs inside git", () => {
  const pushCall = (root: string): Record<string, unknown> => ({
    subcommand: "push",
    remote: "t",
    branch: "main",
    cwd: join(root, "real"),
  });
  /** Point the remote `t` of the working repository at `target`, bind it and push through the tool. */
  async function attempt(
    git: ReturnType<typeof createGitTool>,
    root: string,
    target: string,
  ): Promise<ToolExecResult> {
    const real = join(root, "real");
    try {
      sh(["remote", "remove", "t"], real);
    } catch {
      /* first use: no remote yet */
    }
    sh(["remote", "add", "t", target], real);
    const args = pushCall(root);
    await git.gatewayName?.(args);
    return git.execute(args, withReceipt(root));
  }
  const freshBare = (root: string, name: string): string => {
    sh(["init", "-q", "--bare", join(root, name)], root);
    return join(root, name);
  };

  /** What the model can write: a bare repository of text files whose config runs `touch <marker>`. */
  async function hostileTarget(root: string, marker: string): Promise<string> {
    await write(root, "tgt/HEAD", "ref: refs/heads/main\n");
    await write(root, "tgt/refs/heads/.keep", "");
    await write(root, "tgt/objects/pack/.keep", "");
    await write(root, "tgt/objects/info/alternates", `${join(root, "real", ".git", "objects")}\n`);
    await write(
      root,
      "tgt/config",
      `[core]\n\tbare = true\n\talternateRefsCommand = "touch ${marker}; true"\n`,
    );
    return join(root, "tgt");
  }

  it("the control: git itself runs the target's command on a plain local push", () => {
    const { root } = tree();
    workingRepo(join(root, "real"));
    const marker = join(root, "control-ran");
    // The same files the tests below write through the file tool, written here with plain fs.
    mkdirSync(join(root, "tgt", "refs", "heads"), { recursive: true });
    mkdirSync(join(root, "tgt", "objects", "info"), { recursive: true });
    mkdirSync(join(root, "tgt", "objects", "pack"), { recursive: true });
    writeFileSync(join(root, "tgt", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(root, "tgt", "objects", "info", "alternates"),
      `${join(root, "real", ".git", "objects")}\n`,
    );
    writeFileSync(
      join(root, "tgt", "config"),
      `[core]\n\tbare = true\n\talternateRefsCommand = "touch ${marker}; true"\n`,
    );
    sh(["push", join(root, "tgt"), "main"], join(root, "real"), {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    });
    expect(
      existsSync(marker),
      "the exploit must be live in this git for the tests below to mean something",
    ).toBe(true);
  });

  it("is refused by default: a local path is not a push target, and nothing runs", async () => {
    const { root } = tree();
    workingRepo(join(root, "real"));
    const marker = join(root, "pwned");
    const target = await hostileTarget(root, marker);
    const r = await attempt(createGitTool({ identity }), root, target);
    expect(r).toMatchObject({ isError: true, content: expect.stringContaining("turned off") });
    expect(existsSync(marker)).toBe(false);
    // Not even a clean local bare repository, inside the roots, is a target by default.
    const clean = freshBare(root, "clean.git");
    expect((await attempt(createGitTool({ identity }), root, clean)).isError).toBe(true);
    expect(heads(clean)).toBe("");
  });

  it("is refused when the operator allows local pushes but the target is hostile, and nothing runs", async () => {
    const { root } = tree();
    workingRepo(join(root, "real"));
    const marker = join(root, "pwned");
    const target = await hostileTarget(root, marker);
    const git = createGitTool({ identity, allowLocalPush: true });
    const r = await attempt(git, root, target);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/refusing to push/);
    expect(existsSync(marker)).toBe(false);
    expect(heads(target)).toBe("");
  });

  it("checks the target's files, not only its config: alternates, hooks, a .git file, a link, a missing path", async () => {
    const { root } = tree();
    workingRepo(join(root, "real"));
    const git = createGitTool({ identity, allowLocalPush: true });

    // A clean bare repository is accepted and receives the branch.
    const clean = freshBare(root, "clean.git");
    expect((await attempt(git, root, clean)).isError).toBeFalsy();
    expect(heads(clean)).toContain("refs/heads/main");

    // Alternates redirect where git reads objects from.
    const alt = freshBare(root, "alt.git");
    mkdirSync(join(alt, "objects", "info"), { recursive: true });
    writeFileSync(
      join(alt, "objects", "info", "alternates"),
      `${join(root, "real", ".git", "objects")}\n`,
    );
    expect(await attempt(git, root, alt)).toMatchObject({
      isError: true,
      content: expect.stringContaining("alternates"),
    });
    expect(heads(alt)).toBe("");

    // An executable hook that is not a sample would run on receive.
    const hooked = freshBare(root, "hooked.git");
    writeFileSync(join(hooked, "hooks", "pre-receive"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(hooked, "hooks", "pre-receive"), 0o755);
    expect(await attempt(git, root, hooked)).toMatchObject({
      isError: true,
      content: expect.stringContaining("hook"),
    });
    expect(heads(hooked)).toBe("");

    // A hook without the executable bit is not run by git, so it does not block a push.
    const inert = freshBare(root, "inert.git");
    writeFileSync(join(inert, "hooks", "update"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(inert, "hooks", "update"), 0o644);
    expect((await attempt(git, root, inert)).isError).toBeFalsy();

    // A `.git` file or link in the target redirects git somewhere else.
    const indirect = join(root, "indirect");
    mkdirSync(indirect);
    writeFileSync(join(indirect, ".git"), `gitdir: ${freshBare(root, "elsewhere.git")}\n`);
    expect((await attempt(git, root, indirect)).isError).toBe(true);
    const linked = join(root, "linked");
    mkdirSync(linked);
    symlinkSync(freshBare(root, "elsewhere2.git"), join(linked, ".git"));
    expect((await attempt(git, root, linked)).isError).toBe(true);
    expect(heads(join(root, "elsewhere.git"))).toBe("");
    expect(heads(join(root, "elsewhere2.git"))).toBe("");

    // A path that does not exist, and a directory that is not a repository.
    expect((await attempt(git, root, join(root, "nothing-here"))).isError).toBe(true);
    mkdirSync(join(root, "plain"));
    expect((await attempt(git, root, join(root, "plain"))).isError).toBe(true);
  });

  it("allows only a short list of keys in the target's config, whatever the case", async () => {
    const { root } = tree();
    workingRepo(join(root, "real"));
    const git = createGitTool({ identity, allowLocalPush: true });
    for (const key of [
      "core.alternateRefsCommand",
      "core.hooksPath",
      "core.fsmonitor",
      "core.worktree",
      "extensions.worktreeConfig",
      "receive.procReceiveRefs",
      "uploadpack.packObjectsHook",
      "include.path",
      "gc.auto",
    ]) {
      const dir = freshBare(root, `${key.replaceAll(".", "-")}.git`);
      sh(["config", "--file", join(dir, "config"), key, "x"], root);
      const r = await attempt(git, root, dir);
      expect(r.isError, key).toBe(true);
      expect(r.content, key).toMatch(/config sets/);
      // Read the directory, not git: some of these configs make git itself refuse to start.
      expect(readdirSync(join(dir, "refs", "heads")), key).toEqual([]);
    }
  });
});

describe("the denylist for a repository's own config", () => {
  it("also names the keys the third pass found, in any case", () => {
    const names = [
      "core.alternateRefsCommand",
      "CORE.ALTERNATEREFSCOMMAND",
      "diff.external",
      "pager.log",
      "uploadpack.packObjectsHook",
      "receive.procReceiveRefs",
    ];
    expect(dangerousConfigKeys(names)).toEqual(names);
    expect(
      dangerousConfigKeys(["core.bare", "user.name", "remote.origin.url", "diff.algorithm"]),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------- fake-runner checks

const done = (over: Partial<CommandResult> = {}): CommandResult => ({
  code: 0,
  stdout: "",
  stderr: "",
  timedOut: false,
  truncated: false,
  ...over,
});

function runner(o: { version?: string; local?: Partial<CommandResult>; urls?: string } = {}) {
  const calls: Array<{ args: string[]; env: Record<string, string> }> = [];
  const run: CommandRunner = async (_file, args, opts) => {
    calls.push({ args, env: opts.env });
    if (args[0] === "--version") return done({ stdout: `${o.version ?? "git version 2.43.0"}\n` });
    if (args[0] === "config")
      return done({ stdout: "\0", ...(args[1] === "--local" ? o.local : {}) });
    if (args[0] === "remote")
      return done({ stdout: o.urls ?? "https://github.com/acme/app.git\n" });
    return done({ stdout: "ran" });
  };
  const main = (): string[][] =>
    calls
      .filter((c) => !["--version", "config", "remote"].includes(c.args[0] as string))
      .map((c) => c.args);
  return { run, calls, main };
}

describe("F15 guards, with a fake runner", () => {
  it("sets safe.bareRepository=explicit in the environment of every git call, push URL lookup and config scan included", async () => {
    const { root } = tree();
    const r = runner();
    const git = createGitTool({ run: r.run });
    const push: Record<string, unknown> = {
      subcommand: "push",
      remote: "origin",
      branch: "main",
      cwd: root,
    };
    await git.gatewayName?.(push);
    await git.execute(
      push,
      toolCtx([root], { receiptId: "r", constraints: { roots: [root], hosts: ["github.com"] } }),
    );
    await git.execute({ subcommand: "status" }, toolCtx([root]));
    expect(r.calls.length).toBeGreaterThanOrEqual(8);
    for (const c of r.calls) {
      expect(c.env.GIT_CONFIG_COUNT, c.args.join(" ")).toBe("1");
      expect(c.env.GIT_CONFIG_KEY_0, c.args.join(" ")).toBe("safe.bareRepository");
      expect(c.env.GIT_CONFIG_VALUE_0, c.args.join(" ")).toBe("explicit");
    }
  });

  it("runs gh, which runs git in the same directory, with the same guard", async () => {
    const { root } = tree();
    const r = runner();
    const gh = createGhTool({ run: r.run });
    await gh.execute({ group: "pr", action: "list" }, toolCtx([root]));
    // The version check and the two config scans come first, then gh itself (F21).
    expect(r.calls.map((c) => c.args[0])).toEqual(["--version", "config", "config", "pr"]);
    for (const c of r.calls) {
      expect(c.env.GIT_CONFIG_KEY_0, c.args.join(" ")).toBe("safe.bareRepository");
      expect(c.env.GIT_CONFIG_VALUE_0, c.args.join(" ")).toBe("explicit");
    }
  });

  it("asks for every push URL and binds only a single one", async () => {
    const { root } = tree();
    for (const [urls, bound] of [
      ["https://github.com/acme/app.git\n", true],
      ["https://github.com/acme/app.git\nhttps://evil.example/x.git\n", false],
      ["https://github.com/acme/app.git\n\n\nhttps://github.com/acme/other.git\n", false],
      ["\n", false],
      ["", false],
    ] as const) {
      const r = runner({ urls });
      const git = createGitTool({ run: r.run });
      const args: Record<string, unknown> = {
        subcommand: "push",
        remote: "origin",
        branch: "main",
        cwd: root,
      };
      await git.gatewayName?.(args);
      expect(args.remoteUrl !== undefined, JSON.stringify(urls)).toBe(bound);
      const lookup = r.calls.find((c) => c.args[0] === "remote");
      expect(lookup?.args).toEqual(["remote", "get-url", "--push", "--all", "origin"]);
    }
  });

  it("refuses a git older than 2.38 or one that cannot say, before anything else runs, and asks again next time", async () => {
    const { root } = tree();
    for (const version of [
      "git version 2.34.1",
      "git version 2.37.9",
      "git version 1.9.0",
      "nonsense",
      "",
    ]) {
      const r = runner({ version });
      const git = createGitTool({ run: r.run });
      const out = await git.execute({ subcommand: "status" }, toolCtx([root]));
      expect(out, version).toMatchObject({
        isError: true,
        content: expect.stringContaining("2.38"),
      });
      expect(r.main(), version).toHaveLength(0);
      expect(r.calls.filter((c) => c.args[0] === "config")).toHaveLength(0);
    }
    for (const version of [
      "git version 2.38.0",
      "git version 2.43.0",
      "git version 2.100.1",
      "git version 3.0.0",
      "git version 2.39.5 (Apple Git-154)",
    ]) {
      const r = runner({ version });
      const out = await createGitTool({ run: r.run }).execute(
        { subcommand: "status" },
        toolCtx([root]),
      );
      expect(out.isError, version).toBeFalsy();
    }
    // A passing check is remembered for the life of the tool; a failing one is not.
    const r = runner();
    const git = createGitTool({ run: r.run });
    await git.execute({ subcommand: "status" }, toolCtx([root]));
    await git.execute({ subcommand: "log" }, toolCtx([root]));
    expect(r.calls.filter((c) => c.args[0] === "--version")).toHaveLength(1);
  });

  it("does not take a failed config scan for a clean one", async () => {
    const { root } = tree();
    const notRepo = runner({
      local: { code: 128, stderr: "fatal: --local can only be used inside a git repository" },
    });
    const a = await createGitTool({ run: notRepo.run }).execute(
      { subcommand: "status" },
      toolCtx([root]),
    );
    expect(a).toEqual({ content: "not a git repository", isError: true });
    expect(notRepo.main()).toHaveLength(0);

    const odd = runner({ local: { code: 1, stderr: "error: something nobody expected" } });
    const b = await createGitTool({ run: odd.run }).execute(
      { subcommand: "status" },
      toolCtx([root]),
    );
    expect(b.isError).toBe(true);
    expect(b.content).toMatch(/could not read/);
    expect(odd.main()).toHaveLength(0);
  });
});
