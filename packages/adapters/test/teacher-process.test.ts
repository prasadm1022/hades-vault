/**
 * HV-059: the managed process and the CLI locator, against real child processes (small node
 * scripts). Process cleanup is checked by looking at the pids afterwards, not by trusting flags.
 */
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { locateCli, runProcess, type ProcessOptions } from "../src/index";
import { fileAppears, readJson, useTempDirs, waitDead } from "./teacher-helpers";

const tmp = useTempDirs();
const NODE = process.execPath;
const opts = (
  over: Partial<ProcessOptions> & { script?: string; argv?: string[] },
): ProcessOptions => {
  const { script, argv, ...rest } = over;
  return {
    file: NODE,
    args: script !== undefined ? ["-e", script, ...(argv ?? [])] : [],
    cwd: tmp(),
    env: { PATH: process.env.PATH ?? "" },
    timeoutMs: 20_000,
    killGraceMs: 50,
    closeGraceMs: 50,
    ...rest,
  };
};

/** Starts a helper that shares our stdio, records both pids in argv[1], then waits forever. */
const WITH_HELPER = `
const { spawn } = require("node:child_process");
const h = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000); setTimeout(() => process.exit(3), 60000)"], { stdio: "inherit" });
require("node:fs").writeFileSync(process.argv[1], JSON.stringify({ pid: process.pid, helper: h.pid }));
setTimeout(() => process.exit(3), 60000);
setInterval(() => {}, 1000);
`;
const pidsOf = (path: string) => readJson<{ pid: number; helper: number }>(path);

describe("runProcess basics", () => {
  it("captures output and the exit code", async () => {
    const r = await runProcess(
      opts({ script: "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)" }),
    );
    expect(r).toMatchObject({
      code: 3,
      signal: null,
      stdout: "out",
      stderr: "err",
      timedOut: false,
      aborted: false,
    });
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("reports a signal death", async () => {
    const r = await runProcess(opts({ script: "process.kill(process.pid, 'SIGKILL')" }));
    expect(r).toMatchObject({ code: null, signal: "SIGKILL" });
  });

  it("writes stdin and closes it", async () => {
    const r = await runProcess(
      opts({ script: "process.stdin.pipe(process.stdout)", stdin: "hello there" }),
    );
    expect(r.stdout).toBe("hello there");
  });

  it("has no shell: metacharacters are plain arguments and nothing is executed", async () => {
    const dir = tmp();
    const args = [
      "; touch pwned",
      "$(touch pwned)",
      "`touch pwned`",
      "a b",
      "*",
      "&& id",
      "'quoted'",
    ];
    const r = await runProcess(
      opts({ cwd: dir, script: "console.log(JSON.stringify(process.argv.slice(1)))", argv: args }),
    );
    expect(JSON.parse(r.stdout)).toEqual(args);
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  });

  it("gives the child exactly the environment it was given", async () => {
    process.env.HV_TEST_PARENT_ONLY = "leak";
    try {
      const r = await runProcess(
        opts({
          env: { PATH: process.env.PATH ?? "", ONLY_THIS: "1" },
          script: "console.log(JSON.stringify(process.env))",
        }),
      );
      const env = JSON.parse(r.stdout) as Record<string, string>;
      expect(env.ONLY_THIS).toBe("1");
      expect(env.HV_TEST_PARENT_ONLY).toBeUndefined();
      expect(env.HOME).toBeUndefined();
    } finally {
      delete process.env.HV_TEST_PARENT_ONLY;
    }
  });

  it("runs in the directory it is given", async () => {
    const dir = tmp();
    const r = await runProcess(opts({ cwd: dir, script: "console.log(process.cwd())" }));
    expect(r.stdout.trim()).toBe(dir);
  });

  it("survives a child that never reads a large stdin", async () => {
    const r = await runProcess(opts({ script: "process.exit(0)", stdin: "x".repeat(5_000_000) }));
    expect(r.code).toBe(0);
  });
});

describe("runProcess failures to start", () => {
  it("reports a missing program, a non-executable file and a missing directory without throwing", async () => {
    const dir = tmp();
    expect((await runProcess(opts({ file: join(dir, "nope"), args: [] }))).spawnError).toBe(
      "ENOENT",
    );
    const plain = join(dir, "plain");
    writeFileSync(plain, "#!/bin/sh\n", { mode: 0o644 });
    expect((await runProcess(opts({ file: plain, args: [] }))).spawnError).toBe("EACCES");
    expect((await runProcess(opts({ script: "1", cwd: join(dir, "missing") }))).spawnError).toBe(
      "ENOENT",
    );
  });

  it("reports an argument Node refuses (a NUL byte) instead of throwing", async () => {
    const r = await runProcess(opts({ file: NODE, args: ["-e", "1", "a\0b"] }));
    expect(r.spawnError).toBeTruthy();
    expect(r.code).toBeNull();
  });
});

describe("runProcess output limits", () => {
  it("keeps only the first bytes of a huge output, stays responsive, and does not deadlock the child", async () => {
    const r = await runProcess(
      opts({
        script:
          "const c = 'x'.repeat(65536); for (let i = 0; i < 160; i++) process.stdout.write(c);",
        maxStdoutBytes: 1000,
      }),
    );
    expect(r).toMatchObject({ code: 0, stdoutTruncated: true });
    expect(r.stdout).toHaveLength(1000);
  });

  it("caps stderr separately", async () => {
    const r = await runProcess(
      opts({ script: "process.stderr.write('e'.repeat(5000))", maxStderrBytes: 100 }),
    );
    expect(r.stderr).toHaveLength(100);
    expect(r.stderrTruncated).toBe(true);
    expect(r.stdoutTruncated).toBe(false);
  });
});

describe("process cleanup", () => {
  it("a timeout stops the child and the helper it started", async () => {
    const pids = join(tmp(), "pids.json");
    const r = await runProcess(opts({ script: WITH_HELPER, argv: [pids], timeoutMs: 400 }));
    expect(r.timedOut).toBe(true);
    expect(r.aborted).toBe(false);
    const { pid, helper } = pidsOf(pids);
    expect(await waitDead(pid)).toBe(true);
    expect(await waitDead(helper)).toBe(true);
  });

  it("an abort stops the child and the helper, and says so", async () => {
    const pids = join(tmp(), "pids.json");
    const ac = new AbortController();
    const running = runProcess(opts({ script: WITH_HELPER, argv: [pids], signal: ac.signal }));
    await fileAppears(pids);
    ac.abort();
    const r = await running;
    expect(r).toMatchObject({ aborted: true, timedOut: false });
    const { pid, helper } = pidsOf(pids);
    expect(await waitDead(pid)).toBe(true);
    expect(await waitDead(helper)).toBe(true);
  });

  it("a run that is already aborted never starts", async () => {
    const dir = tmp();
    const marker = join(dir, "started");
    const ac = new AbortController();
    ac.abort();
    const r = await runProcess(
      opts({
        cwd: dir,
        script: "require('node:fs').writeFileSync('started', '1')",
        signal: ac.signal,
      }),
    );
    expect(r).toMatchObject({ aborted: true, code: null });
    expect(existsSync(marker)).toBe(false);
  });

  it("a child that ignores SIGTERM is killed after the grace period", async () => {
    const pids = join(tmp(), "pids.json");
    const ac = new AbortController();
    const running = runProcess(
      opts({
        script: `process.on("SIGTERM", () => {});\n${WITH_HELPER}`,
        argv: [pids],
        signal: ac.signal,
      }),
    );
    await fileAppears(pids);
    ac.abort();
    const r = await running;
    expect(r.aborted).toBe(true);
    expect(r.signal).toBe("SIGKILL");
    const { pid, helper } = pidsOf(pids);
    expect(await waitDead(pid)).toBe(true);
    expect(await waitDead(helper)).toBe(true);
  });

  it("a helper left holding the pipes after a normal exit is killed, and the run still ends", async () => {
    const pids = join(tmp(), "pids.json");
    const script = `
const { spawn } = require("node:child_process");
const h = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000); setTimeout(() => process.exit(3), 60000)"], { stdio: "inherit" });
require("node:fs").writeFileSync(process.argv[1], JSON.stringify({ pid: process.pid, helper: h.pid }));
process.stdout.write("done");
process.exit(0);
`;
    const r = await runProcess(opts({ script, argv: [pids] }));
    expect(r).toMatchObject({ code: 0, stdout: "done", timedOut: false, aborted: false });
    expect(await waitDead(pidsOf(pids).helper)).toBe(true);
  });

  it("an abort after the child already exited changes nothing", async () => {
    const ac = new AbortController();
    const r = await runProcess(opts({ script: "process.stdout.write('ok')", signal: ac.signal }));
    ac.abort();
    expect(r).toMatchObject({ code: 0, aborted: false, stdout: "ok" });
  });
});

describe("locateCli", () => {
  const exe = (path: string, mode = 0o755) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "#!/bin/sh\n", { mode });
    chmodSync(path, mode);
  };

  it("returns the first executable on PATH, in PATH order and name order", async () => {
    const a = join(tmp(), "a");
    const b = join(tmp(), "b");
    exe(join(a, "codex"));
    exe(join(b, "claude"));
    exe(join(b, "codex"));
    const env = { PATH: `${a}:${b}` };
    expect(await locateCli(["claude"], { env })).toBe(join(b, "claude"));
    expect(await locateCli(["codex"], { env })).toBe(join(a, "codex"));
    expect(await locateCli(["qodercli", "codex"], { env })).toBe(join(a, "codex"));
    expect(await locateCli(["nope"], { env })).toBeUndefined();
  });

  it("skips files that are not executable, directories, and missing PATH entries", async () => {
    const dir = tmp();
    exe(join(dir, "first", "claude"), 0o644);
    mkdirSync(join(dir, "second", "claude"), { recursive: true });
    exe(join(dir, "third", "claude"));
    const env = {
      PATH: [
        join(dir, "first"),
        join(dir, "second"),
        join(dir, "missing"),
        join(dir, "third"),
      ].join(":"),
    };
    expect(await locateCli(["claude"], { env })).toBe(join(dir, "third", "claude"));
  });

  it("ignores relative and empty PATH entries, so a planted file in the working directory is never used", async () => {
    const dir = tmp();
    exe(join(dir, "claude"));
    exe(join(dir, "bin", "claude"));
    const before = process.cwd();
    process.chdir(dir);
    try {
      for (const PATH of [".", "", ":", "bin", `.:bin:${dir}x`, "./bin"])
        expect(
          await locateCli(["claude"], { env: { PATH } }),
          JSON.stringify(PATH),
        ).toBeUndefined();
      expect(await locateCli(["claude"], { env: { PATH: `.:${join(dir, "bin")}` } })).toBe(
        join(dir, "bin", "claude"),
      );
    } finally {
      process.chdir(before);
    }
  });

  it("takes plain file names only", async () => {
    const dir = tmp();
    exe(join(dir, "claude"));
    const env = { PATH: dir };
    for (const name of ["../claude", "bin/claude", "/bin/sh", "", "a b", "claude;id", "$(id)"])
      expect(await locateCli([name], { env }), name).toBeUndefined();
  });

  it("on Windows accepts .exe and .com but not .cmd or .bat shims, which need a shell", async () => {
    const dir = tmp();
    exe(join(dir, "claude.cmd"), 0o644);
    exe(join(dir, "claude.bat"), 0o644);
    exe(join(dir, "codex.exe"), 0o644);
    const env = { PATH: dir };
    expect(await locateCli(["claude"], { env, platform: "win32" })).toBeUndefined();
    expect(await locateCli(["codex"], { env, platform: "win32" })).toBe(join(dir, "codex.exe"));
  });
});
