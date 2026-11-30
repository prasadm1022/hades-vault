/**
 * HV-037: the execution sandbox policy and `exec.run`. Without a container every exec asks first;
 * with one, the network is either off or only the egress proxy.
 */
import { describe, expect, it } from "vitest";
import {
  DockerSandbox,
  EXEC_SANDBOXED,
  EXEC_UNSANDBOXED,
  SandboxPolicy,
  buildDockerArgs,
  createExecTool,
  type CommandOptions,
  type CommandResult,
  type CommandRunner,
  type ExecRequest,
  type ExecResult,
  type SandboxAdapter,
} from "../src/index";
import { toolCtx, useTempTree } from "./tool-helpers";

const tree = useTempTree();

const REQ: ExecRequest = {
  argv: ["node", "-e", "1"],
  cwd: "/work/proj",
  roots: ["/work/proj", "/work/lib"],
  timeoutMs: 1000,
  maxOutputBytes: 1000,
  env: { LANG: "C.UTF-8", PATH: "/usr/bin" },
};

describe("SandboxPolicy", () => {
  const adapter = (
    avail: () => boolean | Promise<boolean>,
    network: "none" | "egress-proxy" = "none",
  ) =>
    ({
      kind: "fake",
      network,
      available: async () => avail(),
      run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, truncated: false }),
    }) satisfies SandboxAdapter;

  it("asks first when no sandbox is configured, and says why", async () => {
    expect(await new SandboxPolicy().resolve()).toEqual({
      mode: "ask-first",
      reason: "no sandbox is configured",
    });
  });

  it("uses the sandbox when it is available and asks first when it is not or its probe fails", async () => {
    const up = adapter(() => true);
    expect((await new SandboxPolicy(up).resolve()).mode).toBe("sandboxed");
    expect(await new SandboxPolicy(adapter(() => false)).resolve()).toEqual({
      mode: "ask-first",
      reason: "fake sandbox is not available",
    });
    const boom = adapter(() => {
      throw new Error("daemon exploded");
    });
    expect((await new SandboxPolicy(boom).resolve()).mode).toBe("ask-first");
  });

  it("re-probes on a timer, so a daemon that comes up or goes down is noticed", async () => {
    let now = 0;
    let avail = false;
    let probes = 0;
    const p = new SandboxPolicy(
      adapter(() => {
        probes++;
        return avail;
      }),
      { recheckMs: 1000, now: () => now },
    );
    expect((await p.resolve()).mode).toBe("ask-first");
    avail = true;
    now = 999;
    expect((await p.resolve()).mode).toBe("ask-first"); // cached, not asked again
    expect(probes).toBe(1);
    now = 1000;
    expect((await p.resolve()).mode).toBe("sandboxed");
    avail = false;
    now = 2000;
    expect((await p.resolve()).mode).toBe("ask-first");
    expect(probes).toBe(3);
  });
});

describe("DockerSandbox argv", () => {
  const docker = { image: "hades-sandbox@sha256:abc" };
  const get = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

  it("drops privileges, isolates the network and the filesystem, and limits resources", () => {
    const args = buildDockerArgs(docker, REQ, "hades-exec-1");
    expect(args.slice(0, 4)).toEqual(["run", "--rm", "--name", "hades-exec-1"]);
    expect(get(args, "--cap-drop")).toBe("ALL");
    expect(get(args, "--security-opt")).toBe("no-new-privileges");
    expect(get(args, "--network")).toBe("none");
    expect(args).toContain("--read-only");
    expect(get(args, "--pids-limit")).toBe("256");
    expect(get(args, "--memory")).toBe("1g");
    expect(get(args, "--cpus")).toBe("2");
    expect(args).not.toContain("--privileged");
    expect(args.join(" ")).not.toMatch(/--network (host|bridge)/);
  });

  it("mounts only the granted roots, at the same path, and sets the working directory", () => {
    const args = buildDockerArgs(docker, REQ, "n");
    const mounts = args.flatMap((a, i) => (args[i - 1] === "-v" ? [a] : []));
    expect(mounts).toEqual(["/work/proj:/work/proj:rw", "/work/lib:/work/lib:rw"]);
    expect(get(args, "-w")).toBe("/work/proj");
  });

  it("puts the image before the command, so model-chosen words cannot become docker flags", () => {
    const hostile: ExecRequest = { ...REQ, argv: ["--privileged", "-v", "/:/host", "sh"] };
    const args = buildDockerArgs(docker, hostile, "n");
    const at = args.indexOf(docker.image);
    expect(args.slice(at)).toEqual([docker.image, "--privileged", "-v", "/:/host", "sh"]);
    expect(args.slice(0, at)).not.toContain("--privileged");
    expect(args.slice(0, at).filter((a) => a === "/:/host")).toEqual([]);
  });

  it("passes the environment through -e and refuses names that are not variable names", () => {
    const args = buildDockerArgs(docker, REQ, "n");
    expect(args).toContain("LANG=C.UTF-8");
    expect(() => buildDockerArgs(docker, { ...REQ, env: { "A=B": "x" } }, "n")).toThrow(
      /invalid environment variable name/,
    );
    expect(() => buildDockerArgs(docker, { ...REQ, env: { "-v": "x" } }, "n")).toThrow(
      /invalid environment/,
    );
  });

  it("refuses to mount a root docker would misread, or a relative one", () => {
    for (const root of ["relative", "/a:b", "/a,b", "/a\nb", "/a\0b"])
      expect(() => buildDockerArgs(docker, { ...REQ, roots: [root] }, "n"), root).toThrow(
        /cannot be mounted/,
      );
    expect(() => buildDockerArgs(docker, { ...REQ, cwd: "rel" }, "n")).toThrow(/cannot be mounted/);
  });

  it("applies user and resource overrides", () => {
    const args = buildDockerArgs(
      { ...docker, user: "1000:1000", memory: "256m", cpus: "1", pidsLimit: 32 },
      REQ,
      "n",
    );
    expect(get(args, "--user")).toBe("1000:1000");
    expect(get(args, "--memory")).toBe("256m");
    expect(get(args, "--cpus")).toBe("1");
    expect(get(args, "--pids-limit")).toBe("32");
  });

  describe("network: only the egress proxy", () => {
    const net = { egressProxy: "http://hv-egress:8080", dockerNetwork: "hades-egress" };

    it("joins the named isolated network and points every proxy variable at the egress broker", () => {
      const args = buildDockerArgs({ ...docker, network: net }, REQ, "n");
      expect(get(args, "--network")).toBe("hades-egress");
      for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"])
        expect(args).toContain(`${k}=http://hv-egress:8080`);
    });

    it("the adapter reports 'egress-proxy' or 'none': there is no value for open network", () => {
      expect(new DockerSandbox(docker).network).toBe("none");
      expect(new DockerSandbox({ ...docker, network: "none" }).network).toBe("none");
      expect(new DockerSandbox({ ...docker, network: net }).network).toBe("egress-proxy");
    });

    it("refuses docker networks that are not isolated, and a proxy that is not a plain http(s) URL", () => {
      for (const dockerNetwork of [
        "host",
        "bridge",
        "Host",
        "default",
        "container:x",
        "x y",
        "-x",
        "",
        "a".repeat(80),
      ])
        expect(
          () => new DockerSandbox({ ...docker, network: { ...net, dockerNetwork } }),
          dockerNetwork,
        ).toThrow(/isolated network/);
      for (const egressProxy of [
        "not a url",
        "ftp://proxy",
        "socks5://proxy:1080",
        "http://user:pw@proxy:8080",
      ])
        expect(
          () => new DockerSandbox({ ...docker, network: { ...net, egressProxy } }),
          egressProxy,
        ).toThrow(/egressProxy/);
      expect(() =>
        buildDockerArgs({ ...docker, network: { ...net, dockerNetwork: "host" } }, REQ, "n"),
      ).toThrow(/isolated network/);
    });
  });
});

describe("DockerSandbox with a fake docker CLI", () => {
  const ok = (over: Partial<CommandResult> = {}): CommandResult => ({
    code: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
    truncated: false,
    ...over,
  });
  function fakeDocker(handler: (args: string[]) => CommandResult | Promise<CommandResult>) {
    const calls: { file: string; args: string[]; opts: CommandOptions }[] = [];
    const run: CommandRunner = async (file, args, opts) => {
      calls.push({ file, args, opts });
      return handler(args);
    };
    return { run, calls };
  }

  it("is available when `docker version` answers with a server version, and not otherwise", async () => {
    const up = fakeDocker(() => ok({ stdout: "27.1.1\n" }));
    expect(await new DockerSandbox({ image: "i", run: up.run }).available()).toBe(true);
    expect(up.calls[0]?.args).toEqual(["version", "--format", "{{.Server.Version}}"]);
    expect(
      await new DockerSandbox({
        image: "i",
        run: fakeDocker(() => ok({ code: 1 })).run,
      }).available(),
    ).toBe(false);
    expect(
      await new DockerSandbox({
        image: "i",
        run: fakeDocker(() => ok({ stdout: "  \n" })).run,
      }).available(),
    ).toBe(false);
    const gone: CommandRunner = () => Promise.reject(new Error("docker is not installed"));
    expect(await new DockerSandbox({ image: "i", run: gone }).available()).toBe(false);
  });

  it("runs the container with the built argv and returns the program's output", async () => {
    const d = fakeDocker(() => ok({ stdout: "hi\n", stderr: "warn\n", code: 3 }));
    const res = await new DockerSandbox({ image: "img", run: d.run }).run(REQ);
    expect(res).toEqual({
      exitCode: 3,
      stdout: "hi\n",
      stderr: "warn\n",
      timedOut: false,
      truncated: false,
    });
    expect(d.calls).toHaveLength(1);
    const { args, opts, file } = d.calls[0] as (typeof d.calls)[number];
    expect(file).toBe("docker");
    expect(args.at(-4)).toBe("img");
    expect(opts).toMatchObject({ timeoutMs: 1000, maxBuffer: 1000, cwd: "/" });
    // The docker CLI itself gets a bare environment: nothing of ours is inherited.
    expect(Object.keys(opts.env)).toEqual(["PATH"]);
  });

  it("removes the named container when a run times out or floods the output, because killing the CLI does not", async () => {
    for (const bad of [
      { timedOut: true, code: null },
      { truncated: true, code: null },
    ] as const) {
      const d = fakeDocker((args) => (args[0] === "run" ? ok(bad) : ok()));
      await new DockerSandbox({ image: "img", run: d.run, dockerBinary: "podman" }).run(REQ);
      expect(d.calls).toHaveLength(2);
      const name = d.calls[0]?.args[d.calls[0].args.indexOf("--name") + 1];
      expect(name).toMatch(/^hades-exec-[0-9a-f]{12}$/);
      expect(d.calls[1]).toMatchObject({ file: "podman", args: ["rm", "-f", name] });
    }
  });

  it("does not remove anything after a normal run, and gives each run its own container name", async () => {
    const d = fakeDocker(() => ok());
    const s = new DockerSandbox({ image: "img", run: d.run });
    await s.run(REQ);
    await s.run(REQ);
    expect(d.calls.map((c) => c.args[0])).toEqual(["run", "run"]);
    const names = d.calls.map((c) => c.args[c.args.indexOf("--name") + 1]);
    expect(new Set(names).size).toBe(2);
  });
});

describe("exec.run is never silent", () => {
  const out = (over: Partial<ExecResult> = {}): ExecResult => ({
    exitCode: 0,
    stdout: "out",
    stderr: "err",
    timedOut: false,
    truncated: false,
    ...over,
  });
  function fakeAdapter(network: "none" | "egress-proxy" = "none", result: ExecResult = out()) {
    const runs: ExecRequest[] = [];
    const a: SandboxAdapter = {
      kind: "fake",
      network,
      available: async () => true,
      run: async (req) => {
        runs.push(req);
        return result;
      },
    };
    return { a, runs };
  }
  function hostRunner(result: Partial<CommandResult> = {}) {
    const calls: { file: string; args: string[]; opts: CommandOptions }[] = [];
    const run: CommandRunner = async (file, args, opts) => {
      calls.push({ file, args, opts });
      return {
        code: 0,
        stdout: "host out",
        stderr: "",
        timedOut: false,
        truncated: false,
        ...result,
      };
    };
    return { run, calls };
  }
  const exec = (policy: SandboxPolicy, host = hostRunner()) => ({
    tool: createExecTool({ policy, hostRun: host.run }),
    host,
  });

  it("presents the call to the gateway as exec.run with a sandbox and exec.unsandboxed without one", async () => {
    const sandboxed = exec(new SandboxPolicy(fakeAdapter().a)).tool;
    const bare = exec(new SandboxPolicy()).tool;
    expect(await sandboxed.gatewayName?.({})).toBe(EXEC_SANDBOXED);
    expect(await bare.gatewayName?.({})).toBe(EXEC_UNSANDBOXED);
    expect(EXEC_SANDBOXED).toBe("exec.run");
    // The name the model sees is the same either way; only the gateway's view differs.
    expect(sandboxed.spec.name).toBe("exec.run");
    expect(bare.spec.name).toBe("exec.run");
  });

  it("runs in the container with the granted roots, a bare environment and the right directory", async () => {
    const { root } = tree({ "sub/f.txt": "x" });
    const fa = fakeAdapter();
    const { tool, host } = exec(new SandboxPolicy(fa.a));
    process.env.HV_TEST_PARENT_SECRET = "hv-parent-only-secret-7d21";
    try {
      const r = await tool.execute(
        { argv: ["ls", "-l"], cwd: "sub", timeoutMs: 500 },
        toolCtx([root], { authorizedTool: EXEC_SANDBOXED }),
      );
      expect(r.content).toBe("exit code: 0\n--- stdout ---\nout\n--- stderr ---\nerr");
      expect(r.isError).toBe(false);
      expect(r.taint).toBeUndefined();
      expect(fa.runs).toHaveLength(1);
      expect(fa.runs[0]).toMatchObject({
        argv: ["ls", "-l"],
        cwd: `${root}/sub`,
        roots: [root],
        timeoutMs: 500,
      });
      expect(Object.keys(fa.runs[0]?.env ?? {})).not.toContain("HV_TEST_PARENT_SECRET");
      expect(host.calls).toHaveLength(0);
    } finally {
      delete process.env.HV_TEST_PARENT_SECRET;
    }
  });

  it("reports a failing or timed-out program as an error result", async () => {
    const { root } = tree();
    const bad = exec(new SandboxPolicy(fakeAdapter("none", out({ exitCode: 2 })).a)).tool;
    expect(
      (await bad.execute({ argv: ["false"] }, toolCtx([root], { authorizedTool: EXEC_SANDBOXED })))
        .isError,
    ).toBe(true);
    const slow = exec(
      new SandboxPolicy(
        fakeAdapter("none", out({ exitCode: null, timedOut: true, truncated: true })).a,
      ),
    ).tool;
    const r = await slow.execute(
      { argv: ["sleep", "9"] },
      toolCtx([root], { authorizedTool: EXEC_SANDBOXED }),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/^exit code: timeout \(output truncated\)/);
  });

  it("taints the run when the sandbox has network, because what came back crossed the proxy", async () => {
    const { root } = tree();
    const net = exec(new SandboxPolicy(fakeAdapter("egress-proxy").a)).tool;
    const r = await net.execute(
      { argv: ["curl", "x"] },
      toolCtx([root], { authorizedTool: EXEC_SANDBOXED }),
    );
    expect(r.taint).toEqual({ tainted: true, sources: ["exec:network"] });
  });

  it("clamps the timeout to the tool's maximum", async () => {
    const { root } = tree();
    const fa = fakeAdapter();
    const tool = createExecTool({ policy: new SandboxPolicy(fa.a), maxTimeoutMs: 2000 });
    await tool.execute(
      { argv: ["x"], timeoutMs: 600_000 },
      toolCtx([root], { authorizedTool: EXEC_SANDBOXED }),
    );
    await tool.execute({ argv: ["x"] }, toolCtx([root], { authorizedTool: EXEC_SANDBOXED }));
    expect(fa.runs.map((r) => r.timeoutMs)).toEqual([2000, 2000]);
  });

  it("without a sandbox, refuses to run on the host unless the gateway consumed a receipt for this exact call", async () => {
    const { root } = tree();
    const { tool, host } = exec(new SandboxPolicy());
    const ask = { argv: ["echo", "hi"] };
    // Authorized under the right name but with no receipt: the gateway let it through without a card.
    const noReceipt = await tool.execute(
      ask,
      toolCtx([root], { authorizedTool: EXEC_UNSANDBOXED }),
    );
    expect(noReceipt.isError).toBe(true);
    expect(noReceipt.content).toMatch(/needs a human-approved card/);
    // A receipt, but for the sandboxed name: also refused.
    const wrongName = await tool.execute(
      ask,
      toolCtx([root], { authorizedTool: EXEC_SANDBOXED, receiptId: "rcpt_1" }),
    );
    expect(wrongName.isError).toBe(true);
    expect(host.calls).toHaveLength(0);
  });

  it("with the receipt it runs on the host, with a bare environment, and treats the output as untrusted", async () => {
    const { root } = tree();
    const { tool, host } = exec(new SandboxPolicy());
    const r = await tool.execute(
      { argv: ["echo", "hi"] },
      toolCtx([root], { authorizedTool: EXEC_UNSANDBOXED, receiptId: "rcpt_1" }),
    );
    expect(r.content).toContain("host out");
    expect(r.taint).toEqual({ tainted: true, sources: ["exec:host"] });
    expect(host.calls).toHaveLength(1);
    expect(host.calls[0]).toMatchObject({ file: "echo", args: ["hi"], opts: { cwd: root } });
    expect(Object.keys(host.calls[0]?.opts.env ?? {})).not.toContain("HV_TEST_PARENT_SECRET");
  });

  it("refuses when the mode changed between authorization and execution, in either direction", async () => {
    const { root } = tree();
    const fa = fakeAdapter();
    // Authorized as unsandboxed, but a sandbox is up by the time it runs: do not run it either way.
    const up = exec(new SandboxPolicy(fa.a));
    const r1 = await up.tool.execute(
      { argv: ["x"] },
      toolCtx([root], { authorizedTool: EXEC_UNSANDBOXED, receiptId: "r" }),
    );
    expect(r1.isError).toBe(true);
    expect(r1.content).toMatch(/different sandbox mode/);
    expect(fa.runs).toHaveLength(0);
    // Authorized as sandboxed, but the daemon went away: it must not fall through to the host.
    const down = exec(new SandboxPolicy());
    const r2 = await down.tool.execute(
      { argv: ["x"] },
      toolCtx([root], { authorizedTool: EXEC_SANDBOXED }),
    );
    expect(r2.isError).toBe(true);
    expect(down.host.calls).toHaveLength(0);
  });

  it("validates the arguments and keeps the working directory inside the roots", async () => {
    const { root } = tree({ "f.txt": "x" });
    const fa = fakeAdapter();
    const { tool } = exec(new SandboxPolicy(fa.a));
    const ctx = toolCtx([root], { authorizedTool: EXEC_SANDBOXED });
    for (const args of [
      {},
      { argv: [] },
      { argv: "ls" },
      { argv: [1] },
      { argv: ["x"], timeoutMs: 1 },
    ])
      expect((await tool.execute(args, ctx)).isError, JSON.stringify(args)).toBe(true);
    for (const cwd of ["..", "/", "../outside", "f.txt", "missing"])
      expect((await tool.execute({ argv: ["x"], cwd }, ctx)).isError, cwd).toBe(true);
    expect(
      (await tool.execute({ argv: ["x"] }, toolCtx(undefined, { authorizedTool: EXEC_SANDBOXED })))
        .content,
    ).toMatch(/no filesystem roots/);
    expect(fa.runs).toHaveLength(0);
  });
});
