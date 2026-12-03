/**
 * HV-036: the `git` and `gh` tools. `git push` and every `gh` write are external writes: the tools
 * are classed write-external, and refuse to run unless the gateway says it consumed a receipt.
 * Argv is built by us, with no shell and no force option; a hostile repository config is refused.
 * Most tests use a fake command runner; a few run real git in a temp directory.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  GH_ACTIONS,
  GIT_EXTERNAL,
  GIT_LOCAL,
  GIT_READ,
  GIT_SUBCOMMANDS,
  buildGhArgs,
  buildGitArgs,
  createGhTool,
  createGitTool,
  dangerousConfigKeys,
  type CommandOptions,
  type CommandResult,
  type CommandRunner,
  type LocalTool,
  type ToolExecResult,
} from "../src/index";
import { rig, runInput, USAGE_3500 } from "./helpers";
import { toolCtx, useTempTree } from "./tool-helpers";

const tree = useTempTree();

interface Call {
  file: string;
  args: string[];
  opts: CommandOptions;
}
const done = (over: Partial<CommandResult> = {}): CommandResult => ({
  code: 0,
  stdout: "OUT",
  stderr: "",
  timedOut: false,
  truncated: false,
  ...over,
});

/** A runner that records calls. `config` is what `git config --list --name-only -z` reports. */
function fakeRunner(
  o: {
    config?: string[];
    main?: Partial<CommandResult>;
    local?: Partial<CommandResult>;
    /** What `git remote get-url --push --all` reports. */
    pushUrl?: string;
    /** What `git --version` reports. */
    version?: string;
  } = {},
) {
  const calls: Call[] = [];
  const run: CommandRunner = async (file, args, opts) => {
    calls.push({ file, args, opts });
    if (file === "git" && args[0] === "--version")
      return done({ stdout: `${o.version ?? "git version 2.43.0"}\n` });
    if (file === "git" && args[0] === "config")
      return done({ stdout: `${(o.config ?? []).join("\0")}\0`, ...o.local });
    if (file === "git" && args[0] === "remote")
      return done({ stdout: `${o.pushUrl ?? PUSH_URL}\n` });
    return done(o.main);
  };
  /** The calls that were the real command, not the config scan or the push URL lookup. */
  const main = () =>
    calls.filter(
      (c) => !(c.file === "git" && ["--version", "config", "remote"].includes(c.args[0] as string)),
    );
  return { run, calls, main };
}
const PUSH_URL = "https://github.com/acme/app.git";
/** What every push carries besides the remote and the refspec: tags and submodules stay out of it. */
const PUSH_FIXED = ["push", "--no-follow-tags", "--recurse-submodules=no"];
/** The argv of the `push` call in the tests below (remote `origin`, branch `main`). */
const PUSH_ARGV = [...PUSH_FIXED, "origin", "refs/heads/main:refs/heads/main"];
/** A context for a push the gateway allowed: a receipt, the roots, and the hosts the grant names. */
const pushCtx = (root: string, hosts: string[] = ["github.com"]) =>
  toolCtx([root], { ...{ receiptId: "rcpt_1" }, constraints: { roots: [root], hosts } });
/** Strip the `-c key=value` hardening pairs to get the subcommand and its arguments. */
const subArgs = (args: string[]): string[] => {
  let i = 0;
  while (args[i] === "-c") i += 2;
  return args.slice(i);
};
const overrides = (args: string[]): string[] => {
  const o: string[] = [];
  for (let i = 0; args[i] === "-c"; i += 2) o.push(args[i + 1] as string);
  return o;
};

const gitTool = (o: Parameters<typeof createGitTool>[0] = {}): LocalTool => createGitTool(o);
const withReceipt = { receiptId: "rcpt_1" };

describe("git argv, by subcommand", () => {
  const a = (subcommand: string, extra: Record<string, unknown> = {}) =>
    ({ subcommand, ...extra }) as Parameters<typeof buildGitArgs>[0];

  it("builds each subcommand from structured arguments", () => {
    const t: [Parameters<typeof buildGitArgs>[0], string[], string[]][] = [
      [a("status"), [], ["status", "--porcelain=v1", "--branch"]],
      [a("status"), ["src"], ["status", "--porcelain=v1", "--branch", "--", "src"]],
      [
        a("log", { maxCount: 5, ref: "main" }),
        [],
        [
          "log",
          "--max-count=5",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--date=short",
          "--format=%h %ad %an %s",
          "main",
        ],
      ],
      [
        a("diff", { staged: true }),
        ["a.ts"],
        ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--cached", "--", "a.ts"],
      ],
      [a("show"), [], ["show", "--no-color", "--no-ext-diff", "--no-textconv", "HEAD"]],
      [a("blame", { ref: "v1" }), ["a.ts"], ["blame", "--no-textconv", "v1", "--", "a.ts"]],
      [a("rev-parse"), [], ["rev-parse", "--verify", "HEAD"]],
      [a("ls-files"), ["src"], ["ls-files", "--", "src"]],
      [a("branch-list"), [], ["branch", "--list", "--all", "--no-color"]],
      [a("add"), ["a.ts", "b.ts"], ["add", "--", "a.ts", "b.ts"]],
      [
        a("commit", { message: "fix: it" }),
        [],
        ["commit", "--no-verify", "--no-gpg-sign", "-m", "fix: it"],
      ],
      [
        a("switch", { name: "feat/x", create: true, ref: "main" }),
        [],
        ["switch", "-c", "feat/x", "main"],
      ],
      [a("switch", { name: "main" }), [], ["switch", "main"]],
      [a("branch", { name: "topic" }), [], ["branch", "topic"]],
      [a("tag", { name: "v1", message: "release" }), [], ["tag", "-a", "v1", "-m", "release"]],
      [a("tag", { name: "v1" }), [], ["tag", "v1"]],
      [a("init"), [], ["init"]],
      [a("mv"), ["a", "b"], ["mv", "--", "a", "b"]],
      [a("rm"), ["a"], ["rm", "--", "a"]],
      // One explicit refspec, never a bare branch name or nothing: see F20.
      [
        a("push", { remote: "origin", branch: "main", setUpstream: true }),
        [],
        [...PUSH_FIXED, "--set-upstream", "origin", "refs/heads/main:refs/heads/main"],
      ],
      [
        a("push", { remote: "origin", branch: "feat/x" }),
        [],
        [...PUSH_FIXED, "origin", "refs/heads/feat/x:refs/heads/feat/x"],
      ],
    ];
    for (const [args, paths, want] of t)
      expect(buildGitArgs(args, paths), args.subcommand).toEqual(want);
  });

  it("asks for what a subcommand needs instead of guessing", () => {
    for (const [args, paths, re] of [
      [a("add"), [], /at least one path/],
      [a("rm"), [], /at least one path/],
      [a("commit"), [], /a message/],
      [a("switch"), [], /a branch name/],
      [a("branch"), [], /a branch name/],
      [a("tag"), [], /a tag name/],
      [a("blame"), [], /exactly one path/],
      [a("blame"), ["a", "b"], /exactly one path/],
      [a("mv"), ["a"], /exactly two paths/],
      [a("push", { branch: "main" }), [], /a named remote/],
      [a("push"), [], /a named remote/],
      [a("push", { remote: "origin" }), [], /a branch name/],
    ] as const)
      expect(() => buildGitArgs(args, [...paths]), args.subcommand).toThrow(re);
  });

  it("classifies subcommands the way the vault catalog does: only push is an external write", () => {
    expect([...GIT_EXTERNAL]).toEqual(["push"]);
    expect([...GIT_READ].sort()).toEqual([
      "blame",
      "branch-list",
      "diff",
      "log",
      "ls-files",
      "rev-parse",
      "show",
      "status",
    ]);
    expect([...GIT_LOCAL].sort()).toEqual([
      "add",
      "branch",
      "commit",
      "init",
      "mv",
      "rm",
      "switch",
      "tag",
    ]);
    expect(new Set(GIT_SUBCOMMANDS).size).toBe(GIT_SUBCOMMANDS.length);
    // Nothing destructive is offered at all.
    for (const s of [
      "reset",
      "clean",
      "checkout",
      "restore",
      "stash",
      "merge",
      "rebase",
      "fetch",
      "clone",
      "config",
      "remote",
      "gc",
      "filter-branch",
      "reflog",
    ])
      expect(GIT_SUBCOMMANDS as readonly string[]).not.toContain(s);
  });
});

describe("git tool: how it runs git", () => {
  it("is a write-external local tool, which is what makes the gateway ask for a receipt", () => {
    const t = gitTool();
    expect(t.executor).toBe("local");
    expect(t.spec.actionClass).toBe("write-external");
    expect(t.untrusted).toBeUndefined();
    expect(gitTool({ untrustedOutput: true }).untrusted).toBe(true);
  });

  it("runs git without a shell, with every hardening override, a bare environment and no prompts", async () => {
    const { root } = tree();
    const fr = fakeRunner();
    process.env.HV_TEST_PARENT_SECRET = "hv-parent-only-secret-7d21";
    try {
      const r = await gitTool({ run: fr.run }).execute({ subcommand: "status" }, toolCtx([root]));
      expect(r).toEqual({ content: "OUT" });
    } finally {
      delete process.env.HV_TEST_PARENT_SECRET;
    }
    const [call] = fr.main();
    expect(call?.file).toBe("git");
    expect(subArgs(call?.args ?? [])).toEqual(["status", "--porcelain=v1", "--branch"]);
    expect(overrides(call?.args ?? [])).toEqual(
      expect.arrayContaining([
        "core.hooksPath=/dev/null",
        "core.fsmonitor=false",
        "core.pager=cat",
        "protocol.ext.allow=never",
        "commit.gpgsign=false",
        "tag.gpgsign=false",
        "gc.auto=0",
      ]),
    );
    expect(call?.opts.cwd).toBe(root);
    expect(call?.opts.env).toMatchObject({
      GIT_TERMINAL_PROMPT: "0",
      GIT_LITERAL_PATHSPECS: "1",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0",
    });
    expect(Object.keys(call?.opts.env ?? {})).not.toContain("HV_TEST_PARENT_SECRET");
    expect(call?.opts.env.SSH_AUTH_SOCK).toBeUndefined();
  });

  it("scans the repository's own config before running anything else", async () => {
    const { root } = tree();
    const fr = fakeRunner();
    await gitTool({ run: fr.run }).execute({ subcommand: "log" }, toolCtx([root]));
    // The version probe comes first (F15); then the config scan, before the command itself.
    expect(fr.calls[0]?.args).toEqual(["--version"]);
    expect(fr.calls.slice(1, 3).map((c) => c.args)).toEqual([
      ["config", "--local", "--list", "--name-only", "-z"],
      ["config", "--worktree", "--list", "--name-only", "-z"],
    ]);
    expect(fr.calls).toHaveLength(4); // probe, two scans, the command
  });

  it("adds a commit identity only where git needs one", async () => {
    const { root } = tree();
    const fr = fakeRunner();
    const t = gitTool({
      run: fr.run,
      identity: { name: "Agent Bot", email: "bot@example.invalid" },
    });
    await t.execute({ subcommand: "commit", message: "m" }, toolCtx([root]));
    await t.execute({ subcommand: "tag", name: "v1", message: "m" }, toolCtx([root]));
    await t.execute({ subcommand: "tag", name: "v2" }, toolCtx([root]));
    await t.execute({ subcommand: "log" }, toolCtx([root]));
    const ids = fr.main().map((c) => overrides(c.args).filter((o) => o.startsWith("user.")));
    expect(ids[0]).toEqual(["user.name=Agent Bot", "user.email=bot@example.invalid"]);
    expect(ids[1]).toEqual(["user.name=Agent Bot", "user.email=bot@example.invalid"]);
    expect(ids[2]).toEqual([]);
    expect(ids[3]).toEqual([]);
  });

  it("reports failures, timeouts and empty output in words the model can use", async () => {
    const { root } = tree();
    const t = (main: Partial<CommandResult>) => gitTool({ run: fakeRunner({ main }).run });
    expect(
      await t({ code: 128, stderr: "fatal: bad revision\n", stdout: "" }).execute(
        { subcommand: "log" },
        toolCtx([root]),
      ),
    ).toEqual({ content: "git log failed (exit 128): fatal: bad revision", isError: true });
    expect(
      await t({ timedOut: true, code: null }).execute({ subcommand: "log" }, toolCtx([root])),
    ).toEqual({ content: "git log timed out after 60000 ms", isError: true });
    expect(
      (
        await t({ stdout: "  \n", stderr: "Switched to a new branch" }).execute(
          { subcommand: "log" },
          toolCtx([root]),
        )
      ).content,
    ).toBe("Switched to a new branch");
    expect((await t({ stdout: "" }).execute({ subcommand: "log" }, toolCtx([root]))).content).toBe(
      "(no output)",
    );
    const long = await gitTool({
      run: fakeRunner({ main: { stdout: "x".repeat(500) } }).run,
      maxOutputChars: 100,
    }).execute({ subcommand: "log" }, toolCtx([root]));
    expect(long.content).toContain("[output truncated at 100 characters]");
  });

  it("answers bad input and a missing repository with an error result, not a crash", async () => {
    const { root } = tree();
    const fr = fakeRunner({
      local: { code: 128, stdout: "", stderr: "fatal: not a git repository" },
    });
    const t = gitTool({ run: fr.run });
    expect((await t.execute({ subcommand: "status" }, toolCtx([root]))).content).toBe(
      "not a git repository",
    );
    for (const args of [
      {},
      { subcommand: "reset" },
      { subcommand: "log", maxCount: 0 },
      { subcommand: "log", ref: "-p" },
      { subcommand: "log", ref: "a b" },
      { subcommand: "switch", name: "../x" },
      { subcommand: "commit", message: "" },
    ])
      expect((await t.execute(args, toolCtx([root]))).isError, JSON.stringify(args)).toBe(true);
    expect((await t.execute({ subcommand: "status" }, toolCtx(undefined))).content).toMatch(
      /no filesystem roots/,
    );
    expect(
      (await t.execute({ subcommand: "status", cwd: "missing" }, toolCtx([root]))).isError,
    ).toBe(true);
  });

  it("keeps path arguments inside the granted roots and inside the repository directory", async () => {
    const { root, outside } = tree(
      { "repo/a.txt": "x", "other/b.txt": "y" },
      { "repo/leak": "$OUTSIDE" },
    );
    const fr = fakeRunner();
    const t = gitTool({ run: fr.run });
    const ctx = toolCtx([root]);
    for (const paths of [
      [join(outside, "secret.txt")],
      ["leak/secret.txt"],
      ["../x"],
      ["/etc/passwd"],
    ])
      expect(
        (await t.execute({ subcommand: "add", cwd: "repo", paths }, ctx)).isError,
        paths[0],
      ).toBe(true);
    // Inside the roots but outside the repository directory.
    const other = await t.execute(
      { subcommand: "add", cwd: "repo", paths: [join(root, "other/b.txt")] },
      ctx,
    );
    expect(other).toEqual({ content: "path is outside the repository directory", isError: true });
    expect(fr.main()).toHaveLength(0);
    // Paths are relative to cwd, as in git itself, and are passed relative and after `--`.
    await t.execute({ subcommand: "add", cwd: "repo", paths: ["a.txt"] }, ctx);
    await t.execute({ subcommand: "add", cwd: "repo", paths: [join(root, "repo/a.txt")] }, ctx);
    expect(fr.main().map((c) => subArgs(c.args))).toEqual([
      ["add", "--", "a.txt"],
      ["add", "--", "a.txt"],
    ]);
  });

  it("stops git when the run is aborted by handing it the signal", async () => {
    const { root } = tree();
    const fr = fakeRunner();
    const ac = new AbortController();
    await gitTool({ run: fr.run }).execute(
      { subcommand: "log" },
      toolCtx([root], { signal: ac.signal }),
    );
    expect(fr.main()[0]?.opts.signal).toBe(ac.signal);
  });
});

describe("git tool: a cloned repository is attacker-controlled", () => {
  it("flags every config key through which git can run a program, in any case", () => {
    const bad = [
      "core.fsmonitor",
      "core.hooksPath",
      "core.sshCommand",
      "core.pager",
      "core.editor",
      "core.askpass",
      "core.gitProxy",
      "sequence.editor",
      "gpg.program",
      "gpg.ssh.program",
      "credential.helper",
      "credential.https://x.example.helper",
      "filter.lfs.clean",
      "filter.x.smudge",
      "filter.x.process",
      "diff.x.command",
      "diff.x.textconv",
      "merge.x.driver",
      "merge.x.recursiveDriver",
      "remote.origin.receivepack",
      "remote.origin.uploadpack",
      "remote.origin.vcs",
      "include.path",
      "includeIf.gitdir:/x/.path",
    ];
    expect(dangerousConfigKeys(bad)).toEqual(bad);
    expect(dangerousConfigKeys(bad.map((k) => k.toUpperCase()))).toHaveLength(bad.length);
    const fine = [
      "user.name",
      "user.email",
      "core.bare",
      "core.filemode",
      "remote.origin.url",
      "remote.origin.fetch",
      "branch.main.remote",
      "filter.lfs.required",
      "diff.algorithm",
    ];
    expect(dangerousConfigKeys(fine)).toEqual([]);
  });

  it("refuses to run when the repository config names such a key, and runs nothing", async () => {
    const { root } = tree();
    const fr = fakeRunner({ config: ["user.name", "core.fsmonitor", "filter.evil.clean"] });
    const r = await gitTool({ run: fr.run }).execute({ subcommand: "status" }, toolCtx([root]));
    expect(r.isError).toBe(true);
    expect(r.content).toBe(
      "refusing to run git: this repository's own config sets core.fsmonitor, filter.evil.clean, which can run a program, reach another host or change what a push sends",
    );
    expect(fr.main()).toHaveLength(0);
  });

  it("does not scan before `init`, which creates the repository", async () => {
    const { root } = tree();
    const fr = fakeRunner();
    await gitTool({ run: fr.run }).execute({ subcommand: "init" }, toolCtx([root]));
    expect(fr.calls.map((c) => subArgs(c.args)[0])).toEqual(["--version", "init"]);
  });
});

describe("git push: an external write that needs a receipt, and no way to force", () => {
  // `remoteUrl` is what the tool's own `gatewayName` adds before the gateway sees the call.
  const push = { subcommand: "push", remote: "origin", branch: "main", remoteUrl: PUSH_URL };

  it("refuses without a receipt and never reaches git", async () => {
    const { root } = tree();
    const fr = fakeRunner();
    const r = await gitTool({ run: fr.run }).execute(push, toolCtx([root]));
    expect(r).toEqual({
      content: "git push needs a human-approved receipt for this exact call",
      isError: true,
    });
    expect(fr.calls).toHaveLength(0);
  });

  it("pushes a named remote and a plain branch once the gateway has consumed a receipt", async () => {
    const { root } = tree();
    const fr = fakeRunner();
    const r = await gitTool({ run: fr.run }).execute(push, pushCtx(root));
    expect(r.isError).toBeUndefined();
    expect(subArgs(fr.main()[0]?.args ?? [])).toEqual(PUSH_ARGV);
  });

  it("forwards the ssh agent socket only to push, only when told to, and never from model input", async () => {
    const { root } = tree();
    const old = process.env.SSH_AUTH_SOCK;
    process.env.SSH_AUTH_SOCK = "/run/user/agent.sock";
    try {
      const plain = fakeRunner();
      await gitTool({ run: plain.run }).execute(push, pushCtx(root));
      expect(plain.main()[0]?.opts.env.SSH_AUTH_SOCK).toBeUndefined();
      const fwd = fakeRunner();
      const t = gitTool({ run: fwd.run, forwardSshAuthSock: true });
      await t.execute(push, pushCtx(root));
      await t.execute({ subcommand: "status" }, toolCtx([root]));
      expect(fwd.main()[0]?.opts.env.SSH_AUTH_SOCK).toBe("/run/user/agent.sock");
      expect(fwd.main()[1]?.opts.env.SSH_AUTH_SOCK).toBeUndefined();
    } finally {
      if (old === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = old;
    }
  });

  it("refuses refspecs and URLs: '+main' would force, ':main' would delete, a URL is an unnamed remote", async () => {
    const { root } = tree();
    const fr = fakeRunner();
    const t = gitTool({ run: fr.run });
    const bad = [
      { remote: "origin", branch: "+main" },
      { remote: "origin", branch: ":main" },
      { remote: "origin", branch: "main:main" },
      { remote: "origin", branch: "HEAD:refs/heads/other" },
      { remote: "origin", branch: "--force" },
      { remote: "origin", branch: "--delete" },
      { remote: "origin", branch: "a..b" },
      { remote: "origin", branch: "/main" },
      { remote: "origin", branch: "main/" },
      { remote: "origin", branch: ".hidden" },
      { remote: "origin", branch: "a/.b" },
      { remote: "origin", branch: "a//b" },
      { remote: "origin", branch: "main.lock" },
      { remote: "origin", branch: "main." },
      { remote: "--force", branch: "main" },
      { remote: "-f", branch: "main" },
      { remote: "https://example.invalid/repo.git", branch: "main" },
      { remote: "git@example.invalid:repo.git", branch: "main" },
      { remote: "--receive-pack=evil", branch: "main" },
    ];
    for (const b of bad) {
      const r = await t.execute({ subcommand: "push", ...b }, toolCtx([root], withReceipt));
      expect(r.isError, JSON.stringify(b)).toBe(true);
    }
    expect(fr.calls).toHaveLength(0);
  });

  it("has no force option: unknown properties are ignored and never reach the command line", async () => {
    const { root } = tree();
    const fr = fakeRunner();
    await gitTool({ run: fr.run }).execute(
      {
        ...push,
        force: true,
        forceWithLease: true,
        "--force": true,
        delete: true,
        mirror: true,
        args: ["--force"],
      },
      pushCtx(root),
    );
    expect(subArgs(fr.main()[0]?.args ?? [])).toEqual(PUSH_ARGV);
  });

  it("never puts a force, delete or refspec element on the command line (property)", async () => {
    const { root } = tree();
    const weird = fc.oneof(
      fc.constantFrom(
        "main",
        "feat/x",
        "+main",
        ":main",
        "--force",
        "-f",
        "a:b",
        "HEAD",
        "refs/heads/x",
        "origin",
        "a b",
        "x..y",
        "--delete",
        "+",
        ":",
      ),
      fc.string({ maxLength: 20 }),
    );
    await fc.assert(
      fc.asyncProperty(weird, weird, fc.boolean(), async (remote, branch, setUpstream) => {
        const fr = fakeRunner();
        await gitTool({ run: fr.run }).execute(
          { subcommand: "push", remote, branch, setUpstream, remoteUrl: PUSH_URL },
          pushCtx(root),
        );
        for (const c of fr.main()) {
          const rest = subArgs(c.args)
            .slice(1)
            .filter((el) => el !== "--set-upstream" && !PUSH_FIXED.includes(el));
          // What is left is the remote and one refspec, and nothing else.
          expect(rest).toHaveLength(2);
          expect(rest[0]).toMatch(/^[A-Za-z0-9._][A-Za-z0-9._-]*$/);
          const m = /^refs\/heads\/([A-Za-z0-9._][A-Za-z0-9._/-]*):refs\/heads\/(.*)$/.exec(
            rest[1] as string,
          );
          expect(m, rest[1]).not.toBeNull();
          // Same name on both sides, and a plain branch name: no range, no `+`, no leading colon.
          expect(m?.[2]).toBe(m?.[1]);
          expect(m?.[1]).not.toContain("..");
        }
      }),
      { numRuns: 150 },
    );
  });

  it("is stopped by the loop when the gateway wants a card: the tool does not run, the run reports the card", async () => {
    const { root } = tree();
    const fr = fakeRunner();
    const tool = gitTool({ run: fr.run });
    const r = rig([{ toolUses: [{ name: "git", input: push }], usage: USAGE_3500 }], [tool]);
    r.gateway.onAuthorize = (call) =>
      (call.args as { subcommand?: string }).subcommand === "push"
        ? { status: "needs-approval", cardId: "card_push", reason: "external write" }
        : { status: "allow", constraints: { roots: [root] } };
    const res = await r.runner.run(runInput([tool]));
    expect(res.outcome).toBe("needs-approval");
    expect(res.pendingCardId).toBe("card_push");
    expect(fr.calls).toHaveLength(0);
  });
});

describe("gh", () => {
  const ghAction = (group: string, action: string, extra: Record<string, unknown> = {}) =>
    ({ group, action, ...extra }) as Parameters<typeof buildGhArgs>[0];

  it("builds argv for a fixed table of actions", () => {
    expect(buildGhArgs(ghAction("pr", "view", { number: 5 }))).toEqual(["pr", "view", "5"]);
    expect(buildGhArgs(ghAction("pr", "list", { limit: 10, repo: "o/n" }))).toEqual([
      "pr",
      "list",
      "--limit",
      "10",
      "--repo",
      "o/n",
    ]);
    expect(
      buildGhArgs(
        ghAction("pr", "create", {
          title: "T",
          body: "B",
          base: "main",
          head: "feat",
          repo: "o/n",
        }),
      ),
    ).toEqual([
      "pr",
      "create",
      "--title",
      "T",
      "--body",
      "B",
      "--base",
      "main",
      "--head",
      "feat",
      "--repo",
      "o/n",
    ]);
    expect(
      buildGhArgs(ghAction("issue", "comment", { number: 3, body: "hi", repo: "o/n" })),
    ).toEqual(["issue", "comment", "3", "--body", "hi", "--repo", "o/n"]);
    expect(buildGhArgs(ghAction("repo", "view", { repo: "o/n" }))).toEqual([
      "repo",
      "view",
      "--repo",
      "o/n",
    ]);
    expect(buildGhArgs(ghAction("run", "list"))).toEqual(["run", "list"]);
    expect(buildGhArgs(ghAction("run", "view", { number: 9 }))).toEqual(["run", "view", "9"]);
  });

  it("refuses everything outside the table, and actions that lack what they need", () => {
    for (const [g, a] of [
      ["pr", "merge"],
      ["pr", "close"],
      ["pr", "edit"],
      ["issue", "delete"],
      ["issue", "close"],
      ["repo", "delete"],
      ["repo", "create"],
      ["run", "rerun"],
      ["run", "cancel"],
      ["pr", ""],
      ["pr", "view --web"],
    ] as const)
      expect(() => buildGhArgs(ghAction(g, a)), `${g} ${a}`).toThrow(/is not allowed/);
    expect(() => buildGhArgs(ghAction("pr", "view"))).toThrow(/needs a number/);
    expect(() => buildGhArgs(ghAction("pr", "create", { repo: "o/n" }))).toThrow(/needs a title/);
    expect(() => buildGhArgs(ghAction("pr", "comment", { number: 1, repo: "o/n" }))).toThrow(
      /needs a body/,
    );
    // A write names the repository it writes to (F21): the receipt is bound to the arguments.
    for (const [g, a, extra] of [
      ["pr", "create", { title: "T" }],
      ["issue", "create", { title: "T" }],
      ["pr", "comment", { number: 1, body: "x" }],
      ["issue", "comment", { number: 1, body: "x" }],
    ] as const)
      expect(() => buildGhArgs(ghAction(g, a, extra)), `${g} ${a}`).toThrow(/needs repo/);
    expect(Object.keys(GH_ACTIONS).sort()).toEqual(["issue", "pr", "repo", "run"]);
  });

  it("is write-external with untrusted output, so every call needs a card and taints the run", () => {
    const t = createGhTool();
    expect(t.spec.actionClass).toBe("write-external");
    expect(t.untrusted).toBe(true);
  });

  async function runGh(
    args: Record<string, unknown>,
    ctxOver: Parameters<typeof toolCtx>[1] = {},
    main: Partial<CommandResult> = {},
  ) {
    const { root } = tree();
    const calls: Call[] = [];
    const run: CommandRunner = async (file, a, opts) => {
      // The git checks gh makes first (version, config scan) are answered like a clean git.
      if (file === "git") {
        if (a[0] === "--version") return done({ stdout: "git version 2.43.0\n" });
        return done({ stdout: "\0" });
      }
      calls.push({ file, args: a, opts });
      return done({ stdout: "PR #5: title", ...main });
    };
    const r = await createGhTool({ run }).execute(args, toolCtx([root], ctxOver));
    return { r, calls };
  }

  it("runs reads and taints the output, with a bare environment and no prompts", async () => {
    process.env.GH_TOKEN = "hv-parent-only-secret-7d21";
    try {
      const { r, calls } = await runGh({ group: "pr", action: "view", number: 5 });
      expect(r).toEqual({ content: "PR #5: title", taint: { tainted: true, sources: ["gh:pr"] } });
      expect(calls[0]).toMatchObject({ file: "gh", args: ["pr", "view", "5"] });
      expect(calls[0]?.opts.env).toMatchObject({
        GH_PROMPT_DISABLED: "1",
        GH_NO_UPDATE_NOTIFIER: "1",
        NO_COLOR: "1",
      });
      expect(Object.keys(calls[0]?.opts.env ?? {})).not.toContain("GH_TOKEN");
    } finally {
      delete process.env.GH_TOKEN;
    }
  });

  it("refuses to create or comment without a receipt, and does so before it runs anything", async () => {
    for (const args of [
      { group: "pr", action: "create", title: "T", repo: "acme/app" },
      { group: "issue", action: "create", title: "T", repo: "acme/app" },
      { group: "pr", action: "comment", number: 1, body: "x", repo: "acme/app" },
    ]) {
      const { r, calls } = await runGh(args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.content).toMatch(/needs a human-approved receipt/);
      expect(calls).toHaveLength(0);
      const ok = await runGh(args, withReceipt);
      expect(ok.r.isError).toBeUndefined();
      expect(ok.calls).toHaveLength(1);
    }
  });

  it("answers failures, timeouts, bad input and a missing grant with error results", async () => {
    expect(
      (
        await runGh(
          { group: "pr", action: "view", number: 5 },
          {},
          { code: 1, stderr: "not found", stdout: "" },
        )
      ).r,
    ).toEqual({ content: "gh failed (exit 1): not found", isError: true });
    expect(
      (await runGh({ group: "pr", action: "list" }, {}, { timedOut: true, code: null })).r,
    ).toEqual({ content: "gh timed out", isError: true });
    for (const args of [
      {},
      { group: "api", action: "x" },
      { group: "auth", action: "token" },
      { group: "pr", action: "merge", number: 1 },
      { group: "pr", action: "view", number: -1 },
      { group: "pr", action: "list", repo: "not a repo" },
      { group: "pr", action: "list", limit: 1000 },
    ])
      expect((await runGh(args)).r.isError, JSON.stringify(args)).toBe(true);
    const { r } = await runGh({ group: "pr", action: "list" }, {}, { stdout: "" });
    expect(r.content).toBe("(no output)");
    expect(
      (await createGhTool().execute({ group: "pr", action: "list" }, toolCtx(undefined))).content,
    ).toMatch(/no filesystem roots/);
  });
});

// Real git, in a temp directory. Skipped where git is not installed.
let hasGit = true;
try {
  execFileSync("git", ["--version"], { stdio: "ignore" });
} catch {
  hasGit = false;
}

/** Run git for test setup, keeping its hints off the test output. */
const sh = (args: string[], cwd: string): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

describe.skipIf(!hasGit)("git tool against real git", () => {
  const real = (root: string) => {
    const t = createGitTool({ identity: { name: "Hades Test", email: "test@hades.invalid" } });
    const ctx = toolCtx([root]);
    return (args: Record<string, unknown>, c = ctx): Promise<ToolExecResult> => t.execute(args, c);
  };
  const ok = (r: ToolExecResult): string => {
    expect(r.isError, r.content).toBeFalsy();
    return r.content;
  };

  it("inits, adds, commits, and reads back log, status, diff, show, ls-files and branches", async () => {
    const { root } = tree();
    const git = real(root);
    ok(await git({ subcommand: "init" }));
    writeFileSync(join(root, "a.txt"), "one\n");
    ok(await git({ subcommand: "add", paths: ["a.txt"] }));
    expect(ok(await git({ subcommand: "status" }))).toContain("A  a.txt");
    ok(await git({ subcommand: "commit", message: "first commit" }));
    expect(ok(await git({ subcommand: "log" }))).toMatch(
      /^[0-9a-f]+ \d{4}-\d{2}-\d{2} Hades Test first commit\n?$/,
    );
    expect(ok(await git({ subcommand: "ls-files" })).trim()).toBe("a.txt");
    writeFileSync(join(root, "a.txt"), "two\n");
    expect(ok(await git({ subcommand: "diff" }))).toContain("-one\n+two");
    expect(ok(await git({ subcommand: "show" }))).toContain("first commit");
    expect(ok(await git({ subcommand: "rev-parse" })).trim()).toMatch(/^[0-9a-f]{40}$/);
    ok(await git({ subcommand: "switch", name: "topic", create: true }));
    expect(ok(await git({ subcommand: "branch-list" }))).toContain("topic");
    expect(ok(await git({ subcommand: "blame", paths: ["a.txt"], ref: "HEAD" }))).toContain("one");
  });

  it("does not run a repository's hooks", async () => {
    const { root } = tree();
    const git = real(root);
    ok(await git({ subcommand: "init" }));
    const marker = join(root, "hook-ran");
    const hook = join(root, ".git", "hooks", "pre-commit");
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    writeFileSync(join(root, "a.txt"), "x\n");
    ok(await git({ subcommand: "add", paths: ["a.txt"] }));
    ok(await git({ subcommand: "commit", message: "m" }));
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a repository whose own config would run a program, and the program never runs", async () => {
    const { root } = tree();
    const git = real(root);
    ok(await git({ subcommand: "init" }));
    const marker = join(root, "fsmonitor-ran");
    sh(["config", "--local", "core.fsmonitor", `touch '${marker}'`], root);
    const r = await git({ subcommand: "status" });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/core\.fsmonitor/);
    expect(existsSync(marker)).toBe(false);
    // A clean filter configured the same way is refused too.
    sh(["config", "--local", "--unset", "core.fsmonitor"], root);
    sh(["config", "--local", "filter.evil.clean", `touch '${marker}'`], root);
    writeFileSync(join(root, ".gitattributes"), "* filter=evil\n");
    writeFileSync(join(root, "a.txt"), "x\n");
    const r2 = await git({ subcommand: "add", paths: ["a.txt"] });
    expect(r2.isError).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it("reads a pathspec-looking file name as a file name, not as pathspec magic", async () => {
    const { root } = tree();
    const git = real(root);
    ok(await git({ subcommand: "init" }));
    writeFileSync(join(root, "a.txt"), "x\n");
    const r = await git({ subcommand: "add", paths: [":(top)a.txt"] });
    expect(r.isError).toBe(true); // no such file named literally ":(top)a.txt"
    expect(ok(await git({ subcommand: "status" }))).not.toContain("A  a.txt");
  });

  it("push to a named remote needs the receipt and, with one, reaches git", async () => {
    const { root } = tree();
    // Local-path targets are off by default (F16); this test is the operator who turned them on.
    const t = createGitTool({
      identity: { name: "Hades Test", email: "test@hades.invalid" },
      allowLocalPush: true,
    });
    const git = (args: Record<string, unknown>, c = toolCtx([root])): Promise<ToolExecResult> =>
      t.execute(args, c);
    ok(await git({ subcommand: "init" }));
    // A remote inside the workspace: a push may only reach a local path the roots cover.
    const remote = join(root, "remote.git");
    sh(["init", "--bare", remote], root);
    sh(["remote", "add", "origin", remote], root);
    writeFileSync(join(root, "a.txt"), "x\n");
    ok(await git({ subcommand: "add", paths: ["a.txt"] }));
    ok(await git({ subcommand: "commit", message: "m" }));
    const branch = sh(["rev-parse", "--abbrev-ref", "HEAD"], root).trim();
    const call = { subcommand: "push", remote: "origin", branch, cwd: root };
    const noReceipt = await git({ ...call });
    expect(noReceipt.content).toMatch(/needs a human-approved receipt/);
    expect(sh(["branch", "--list"], remote)).toBe("");
    // The loop calls gatewayName first; it puts the resolved URL in the call.
    await t.gatewayName?.(call);
    expect((call as Record<string, unknown>).remoteUrl).toBe(remote);
    ok(await git(call, toolCtx([root], withReceipt)));
    expect(sh(["branch", "--list"], remote)).toContain(branch);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("x\n");
  });
});
