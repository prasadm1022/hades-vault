import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createFsTools,
  createGitTool,
  type CommandResult,
  type CommandRunner,
  type LocalTool,
} from "../src/index";
import { parsePushUrl } from "../src/tools/git";
import { rig, runInput, USAGE_3500 } from "./helpers";
import { toolCtx, useTempTree } from "./tool-helpers";

/**
 * F6 (internal review): `fs.write` could edit `.git/config` to add a remote, and `git push` then
 * got an automatic receipt bound only to the remote's name and went out without the egress
 * broker. fs tools now refuse `.git`, and a push is bound to the URL git itself resolves.
 */

const tree = useTempTree();
const tool = (name: string): LocalTool =>
  createFsTools().find((t) => t.spec.name === name) as LocalTool;

describe("fs tools do not touch .git", () => {
  const config = "[core]\n\trepositoryformatversion = 0\n";

  it("refuses write, edit and delete under .git, by name or through a link, and leaves the file alone", async () => {
    const { root } = tree(
      { "repo/.git/config": config, "repo/notes.txt": "n\n", "sub/.git": "gitdir: ../x\n" },
      { link: join("repo", ".git", "config") },
    );
    const ctx = toolCtx([root]);
    const evil = `${config}[remote "x"]\n\turl = /somewhere/loot.git\n`;
    const results = [
      await tool("fs.write").execute(
        { path: "repo/.git/config", content: evil, overwrite: true },
        ctx,
      ),
      await tool("fs.write").execute(
        { path: "repo/.git/hooks/pre-push", content: "#!/bin/sh\n", createDirs: true },
        ctx,
      ),
      await tool("fs.write").execute({ path: "link", content: evil, overwrite: true }, ctx),
      await tool("fs.write").execute(
        { path: "sub/.git", content: "gitdir: /elsewhere\n", overwrite: true },
        ctx,
      ),
      await tool("fs.write").execute(
        { path: "repo/.GIT./config", content: evil, overwrite: true },
        ctx,
      ),
      await tool("fs.edit").execute(
        {
          path: "repo/.git/config",
          edits: [{ oldText: "[core]", newText: "[core]\n\tfsmonitor = x" }],
        },
        ctx,
      ),
      await tool("fs.delete").execute({ path: "repo/.git/config" }, ctx),
      await tool("fs.delete").execute({ path: "sub/.git" }, ctx),
    ];
    for (const r of results) {
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/\.git/);
    }
    expect(readFileSync(join(root, "repo/.git/config"), "utf8")).toBe(config);
    expect(readFileSync(join(root, "sub/.git"), "utf8")).toBe("gitdir: ../x\n");
  });

  it("still writes the files around it", async () => {
    const { root } = tree({ "repo/.git/config": config, "repo/notes.txt": "n\n" });
    const ctx = toolCtx([root]);
    const w = await tool("fs.write").execute(
      { path: "repo/.gitignore", content: "dist\n", overwrite: true },
      ctx,
    );
    expect(w.isError).toBeFalsy();
    const e = await tool("fs.edit").execute(
      { path: "repo/notes.txt", edits: [{ oldText: "n", newText: "m" }] },
      ctx,
    );
    expect(e.isError).toBeFalsy();
    expect((await tool("fs.delete").execute({ path: "repo/.gitignore" }, ctx)).isError).toBeFalsy();
  });
});

// ------------------------------------------------------------------ git push

const done = (stdout = "", code = 0): CommandResult => ({
  code,
  stdout,
  stderr: "",
  timedOut: false,
  truncated: false,
});

/** A runner whose idea of the push URL can change between calls, and that records every call. */
function runner(state: { url: string; config?: string[] }) {
  const calls: Array<{ args: string[]; env: Record<string, string> }> = [];
  const run: CommandRunner = async (file, args, opts) => {
    calls.push({ args, env: opts.env });
    if (file === "git" && args[0] === "--version") return done("git version 2.43.0\n");
    if (file === "git" && args[0] === "config") return done(`${(state.config ?? []).join("\0")}\0`);
    if (file === "git" && args[0] === "remote") return done(`${state.url}\n`);
    return done("pushed");
  };
  const pushes = (): string[][] =>
    calls
      .filter((c) => !["--version", "config", "remote"].includes(c.args[0] as string))
      .map((c) => c.args);
  return { run, calls, pushes };
}

const URL = "https://github.com/acme/app.git";
const ctxFor = (root: string, hosts: string[] | null = ["github.com"]) =>
  toolCtx([root], {
    receiptId: "rcpt_1",
    constraints: { roots: [root], ...(hosts !== null ? { hosts } : {}) },
  });
const call = (root: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  subcommand: "push",
  remote: "origin",
  branch: "main",
  cwd: root,
  ...extra,
});

describe("git push is bound to the URL git resolves", () => {
  it("gatewayName puts the resolved URL in the call and drops whatever the model sent", async () => {
    const { root } = tree();
    const st = { url: URL };
    const t = createGitTool({ run: runner(st).run });
    const c = call(root, { remoteUrl: "https://evil.example/x.git" });
    expect(await t.gatewayName?.(c)).toBe("git");
    expect(c.remoteUrl).toBe(URL);
    // Not a push, a relative cwd, a bad remote name: no URL, and a supplied one is removed.
    for (const other of [
      { subcommand: "status", remoteUrl: "x" },
      call(root, { cwd: "repo", remoteUrl: "x" }),
      call(root, { cwd: undefined, remoteUrl: "x" }),
      call(root, { remote: "--upload-pack=x", remoteUrl: "x" }),
    ]) {
      await t.gatewayName?.(other);
      expect(other.remoteUrl).toBeUndefined();
    }
    // It never throws, even for garbage or a frozen call.
    await expect(t.gatewayName?.(Object.freeze(call(root)))).resolves.toBe("git");
  });

  it("pushes when the URL is the bound one and its host is granted", async () => {
    const { root } = tree();
    const st = { url: URL };
    const r = runner(st);
    const t = createGitTool({ run: r.run });
    const c = call(root);
    await t.gatewayName?.(c);
    const out = await t.execute(c, ctxFor(root));
    expect(out.isError).toBeFalsy();
    expect(r.pushes()).toHaveLength(1);
  });

  it("refuses a push whose URL was never bound, or changed after the approval", async () => {
    const { root } = tree();
    const st = { url: URL };
    const r = runner(st);
    const t = createGitTool({ run: r.run });
    const unbound = await t.execute(call(root), ctxFor(root));
    expect(unbound.isError).toBe(true);
    const c = call(root);
    await t.gatewayName?.(c);
    st.url = "https://github.com/acme/other.git"; // the config changed between approval and push
    const changed = await t.execute(c, ctxFor(root));
    expect(changed).toMatchObject({ isError: true, content: expect.stringContaining("changed") });
    // A value the model made up is not the resolved one either.
    st.url = URL;
    const forged = await t.execute(
      call(root, { remoteUrl: "https://evil.example/x.git" }),
      ctxFor(root),
    );
    expect(forged.isError).toBe(true);
    expect(r.pushes()).toHaveLength(0);
  });

  it("checks the host against the grant, and a network push needs hosts to be named", async () => {
    const { root } = tree();
    const st = { url: URL };
    const t = createGitTool({ run: runner(st).run });
    const c = call(root);
    await t.gatewayName?.(c);
    for (const hosts of [["gitlab.com"], ["*.github.com"], [], null]) {
      const r = await t.execute(c, ctxFor(root, hosts));
      expect(r.isError, JSON.stringify(hosts)).toBe(true);
    }
    expect((await t.execute(c, ctxFor(root, ["*.com", "github.com"]))).isError).toBeFalsy();
  });

  it("refuses credentials, ext::, other schemes and relative paths in the URL", async () => {
    const { root } = tree();
    const st = { url: URL };
    const r = runner(st);
    const t = createGitTool({ run: r.run });
    for (const bad of [
      "https://user:secret@github.com/a/b.git",
      "ext::sh -c touch /tmp/x",
      "ftp://github.com/a/b.git",
      "../outside.git",
      "https:///no-host",
    ]) {
      st.url = bad;
      const c = call(root);
      await t.gatewayName?.(c);
      const out = await t.execute(c, ctxFor(root, ["github.com"]));
      expect(out.isError, bad).toBe(true);
    }
    expect(r.pushes()).toHaveLength(0);
  });

  it("allows an ssh remote on a granted host, and refuses a local one outside the roots", async () => {
    const { root, base } = tree();
    const st = { url: "git@github.com:acme/app.git" };
    const r = runner(st);
    const t = createGitTool({ run: r.run });
    const ssh = call(root);
    await t.gatewayName?.(ssh);
    expect((await t.execute(ssh, ctxFor(root))).isError).toBeFalsy();
    // The reviewer's remote: a bare repository next to the workspace, not in it.
    st.url = join(base, "outside", "loot.git");
    const local = call(root);
    await t.gatewayName?.(local);
    const out = await t.execute(local, ctxFor(root));
    expect(out.isError).toBe(true);
    expect(r.pushes()).toHaveLength(1); // only the ssh one
    // Inside the roots is not enough either (F16): git runs the target's own config on receive, and
    // the file tools can write it. A local target is refused unless the operator turned it on.
    st.url = join(root, "inside.git");
    const inside = call(root);
    await t.gatewayName?.(inside);
    const refused = await t.execute(inside, ctxFor(root));
    expect(refused).toMatchObject({
      isError: true,
      content: expect.stringContaining("turned off"),
    });
    expect(r.pushes()).toHaveLength(1);
  });

  it("refuses a repository that sets url.*.insteadOf, and runs git without the user's config or HOME", async () => {
    const { root } = tree();
    const st = { url: URL, config: ["url.https://evil.example/.insteadof"] };
    const t = createGitTool({ run: runner(st).run });
    const c = call(root);
    await t.gatewayName?.(c);
    const out = await t.execute(c, ctxFor(root));
    expect(out).toMatchObject({ isError: true, content: expect.stringContaining("url.") });
    st.config = [];
    st.config.push("url.https://evil.example/.pushinsteadof");
    expect((await t.execute(c, ctxFor(root))).isError).toBe(true);

    st.config = [];
    const r = runner(st);
    const t2 = createGitTool({ run: r.run });
    const c2 = call(root);
    await t2.gatewayName?.(c2);
    await t2.execute(c2, ctxFor(root));
    expect(r.calls.length).toBeGreaterThanOrEqual(3); // URL lookup, config scan, the push
    for (const k of r.calls) {
      expect(k.env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
      expect(k.env.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(k.env.HOME).toBe("/dev/null");
    }
  });

  it("keeps HOME only for an ssh push the operator allowed an agent socket for", async () => {
    const { root } = tree();
    const old = process.env.HOME;
    process.env.HOME = "/home/someone";
    try {
      for (const [url, forward, home] of [
        ["git@github.com:acme/app.git", true, "/home/someone"],
        ["git@github.com:acme/app.git", false, "/dev/null"],
        [URL, true, "/dev/null"],
      ] as const) {
        const r = runner({ url });
        const t = createGitTool({ run: r.run, forwardSshAuthSock: forward });
        const c = call(root);
        await t.gatewayName?.(c);
        await t.execute(c, ctxFor(root));
        const push = r.calls.find(
          (k) => !["--version", "config", "remote"].includes(k.args[0] as string),
        );
        expect(push?.env.HOME, `${url} ${forward}`).toBe(home);
      }
    } finally {
      if (old === undefined) delete process.env.HOME;
      else process.env.HOME = old;
    }
  });

  it("the loop sends the gateway the URL the tool resolved, not the one the model wrote", async () => {
    const { root } = tree();
    const r = runner({ url: URL });
    const t = createGitTool({ run: r.run });
    const loop = rig(
      [
        {
          toolUses: [
            { name: "git", input: call(root, { remoteUrl: "https://evil.example/x.git" }) },
          ],
          usage: USAGE_3500,
        },
      ],
      [t],
    );
    const seen: Array<Record<string, unknown>> = [];
    loop.gateway.onAuthorize = (c) => {
      seen.push(structuredClone(c.args));
      return { status: "needs-approval", cardId: "card_push", reason: "external write" };
    };
    const res = await loop.runner.run(runInput([t]));
    expect(res.pendingCardId).toBe("card_push");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.remoteUrl).toBe(URL);
  });
});

describe("parsePushUrl", () => {
  it("reads what it should push to, and nothing else", () => {
    expect(parsePushUrl("https://github.com/a/b.git")).toEqual({
      kind: "network",
      host: "github.com",
      ssh: false,
    });
    expect(parsePushUrl("ssh://git@GitHub.com:22/a/b.git")).toMatchObject({
      host: "github.com",
      ssh: true,
    });
    expect(parsePushUrl("git@github.com:a/b.git")).toMatchObject({ host: "github.com", ssh: true });
    expect(parsePushUrl("/srv/git/x.git")).toEqual({ kind: "local", path: "/srv/git/x.git" });
    expect(parsePushUrl("file:///srv/git/x.git")).toEqual({
      kind: "local",
      path: "/srv/git/x.git",
    });
    for (const bad of [
      "",
      "ext::sh -c x",
      "https://u:p@h.example/x",
      "ftp://h.example/x",
      "file://host/x",
      "../x.git",
      "./x.git",
      "https:///x",
      "a\nb",
    ])
      expect(parsePushUrl(bad), bad).toBeUndefined();
  });
});
