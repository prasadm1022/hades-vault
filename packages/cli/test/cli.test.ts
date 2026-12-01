import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { scrub, unsafeTestKdfParams, Vault } from "@hades/vault";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMMANDS, ExitCode, HadesConfig, topHelp, VERSION } from "../src";
import { PASS, fakeIo, hades, initHome, makeHome, type Home } from "./helpers";

const RECOVERY = /\b[0-9A-Z]{4}(?:-[0-9A-Z]{4}){8}\b/g;

let h: Home;
beforeEach(() => {
  h = makeHome();
});
afterEach(() => h.cleanup());

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? filesUnder(join(dir, d.name)) : [join(dir, d.name)],
  );
}

describe("arguments and exit codes", () => {
  it("prints help and exits 0; no command is a usage error", async () => {
    const help = await hades(h.home, ["--help"]);
    expect(help.code).toBe(0);
    for (const c of COMMANDS) expect(help.out).toContain(c.name);
    expect(help.out).toBe(topHelp());
    const none = await hades(h.home, []);
    expect(none.code).toBe(2);
    expect(none.out).toContain("Usage:");
    const v = await hades(h.home, ["--version"]);
    expect(v.out.trim()).toBe(VERSION);
  });

  it("covers every command in the help and gives each its own --help with --json listed", async () => {
    expect(COMMANDS.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        "init",
        "doctor",
        "vault",
        "goal",
        "inbox",
        "approve",
        "deny",
        "status",
        "employees",
        "teams",
        "skills",
        "audit",
        "budget",
        "kill",
        "run",
        "demo",
      ]),
    );
    for (const c of COMMANDS) {
      const r = await hades(h.home, [c.name, "--help"]);
      expect(r.code, c.name).toBe(0);
      expect(r.out).toContain(`hades ${c.name}`);
      expect(r.out).toContain("--json");
    }
  });

  it("exits 2 for an unknown command, option, missing argument or extra argument", async () => {
    const cases: string[][] = [
      ["frobnicate"],
      ["--nope"],
      ["inbox", "--nope"],
      ["inbox", "a", "b"],
      ["approve"],
      ["deny"],
      ["run"],
      ["goal"],
      ["vault"],
      ["vault", "reboot"],
      ["kill", "now", "please"],
      ["budget", "set", "software-development"],
    ];
    for (const argv of cases) {
      const r = await hades(h.home, argv);
      expect(r.code, argv.join(" ")).toBe(2);
      expect(r.err).toMatch(/^hades: /);
    }
  });

  it("answers --json with one document, for every command, success or failure", async () => {
    for (const c of COMMANDS) {
      if (c.name === "demo") continue; // runs the whole company: tested in demo.test.ts
      const r = await hades(h.home, [c.name, "--json"]);
      const doc = r.json();
      expect(typeof doc.ok, c.name).toBe("boolean");
      expect(r.out.trim().split("\n")).toHaveLength(1);
      expect(doc.exit ?? doc.error?.exit, c.name).toBe(r.code);
      if (!doc.ok) expect(r.err).toBe("");
    }
    // before init the commands that need a config say so with exit 3
    for (const name of [
      "inbox",
      "status",
      "employees",
      "teams",
      "skills",
      "audit",
      "budget",
      "kill",
    ]) {
      expect((await hades(h.home, [name, "--json"])).code, name).toBe(ExitCode.notInitialised);
    }
  });

  it("accepts --home before or after the command, and $HADES_HOME", async () => {
    const other = makeHome();
    try {
      await initHome(other);
      const after = await hades(h.home, ["doctor", "--home", other.home, "--json"]);
      expect(after.json().result?.checks).toBeDefined();
      expect(after.code).toBe(0);
      const before = await hades(h.home, ["--home", other.home, "doctor"]);
      expect(before.code).toBe(0);
      const viaEnv = await hades(other.home, ["doctor"]);
      expect(viaEnv.code).toBe(0);
      expect((await hades(h.home, ["doctor"])).code).toBe(ExitCode.notInitialised);
    } finally {
      other.cleanup();
    }
  });

  it("pins the exit codes, and the README documents every one", () => {
    expect(ExitCode).toEqual({
      ok: 0,
      failure: 1,
      usage: 2,
      notInitialised: 3,
      unavailable: 4,
      denied: 5,
      tampered: 6,
      waiting: 7,
      auditFailed: 8,
      auditError: 9,
      interrupted: 130,
    });
    const readme = readFileSync(join(__dirname, "../README.md"), "utf8");
    for (const [name, code] of Object.entries(ExitCode)) {
      expect(readme, name).toMatch(new RegExp(`\\|\\s*${code}\\s*\\|\\s*${name}\\s*\\|`));
    }
  });
});

describe("hades init", () => {
  it("creates a vault, prints the recovery key exactly once, and stores it nowhere", async () => {
    const r = await hades(h.home, ["init", "--passphrase-stdin"], { io: { stdin: [PASS] } });
    expect(r.code).toBe(0);
    const keys = r.out.match(RECOVERY) ?? [];
    expect(keys).toHaveLength(1);
    const key = keys[0] as string;
    expect(r.err).not.toContain(key);
    expect(r.out + r.err).not.toContain(PASS);
    expect(r.out).toContain("shown once");

    // no later command ever prints it
    for (const argv of [
      ["doctor"],
      ["vault", "status"],
      ["status"],
      ["employees"],
      ["budget"],
      ["skills"],
      ["inbox"],
    ]) {
      const later = await hades(h.home, argv);
      expect(later.out + later.err, argv.join(" ")).not.toContain(key);
    }
    // and nothing under the home holds it or the passphrase: not the config, the vault or the logs
    const compact = key.replaceAll("-", "");
    for (const f of filesUnder(h.home)) {
      const bytes = readFileSync(f);
      for (const needle of [key, compact, PASS]) {
        expect(bytes.includes(Buffer.from(needle)), `${f} holds a secret`).toBe(false);
      }
    }
  });

  it("writes a private config with no secret in it", async () => {
    await initHome(h);
    const text = readFileSync(h.paths.config, "utf8");
    const cfg = HadesConfig.parse(JSON.parse(text));
    expect(cfg.approver).toBe("ceo");
    expect(cfg.model.secretHandle).toMatch(/^hv-secret:\/\//); // a handle, never a value
    expect(scrub(text)).toBe(text);
    expect(text).not.toContain(PASS);
    if (process.platform !== "win32") {
      expect(statSync(h.paths.config).mode & 0o777).toBe(0o600);
      expect(statSync(h.home).mode & 0o777).toBe(0o700);
      expect(statSync(cfg.vaultDir).mode & 0o777).toBe(0o700);
    }
    expect(existsSync(join(cfg.vaultDir, "keystore.json"))).toBe(true);
  });

  it("puts the recovery key in the JSON result once, and nowhere else", async () => {
    const r = await hades(h.home, ["init", "--passphrase-stdin", "--json"], {
      io: { stdin: [PASS] },
    });
    const key = String(r.json().result?.recoveryKey);
    expect(key).toMatch(RECOVERY);
    expect(r.out.split(key)).toHaveLength(2);
    expect(r.err).toBe("");
  });

  it("a vault it made opens with the passphrase and not with a wrong one", async () => {
    await initHome(h);
    const cfg = HadesConfig.parse(JSON.parse(readFileSync(h.paths.config, "utf8")));
    await expect(
      Vault.open({
        dir: cfg.vaultDir,
        unlock: { passphrase: "a different passphrase" },
        unsafeTestKdf: unsafeTestKdfParams,
      }),
    ).rejects.toMatchObject({ code: "UNLOCK_FAILED" });
    (
      await Vault.open({
        dir: cfg.vaultDir,
        unlock: { passphrase: PASS },
        unsafeTestKdf: unsafeTestKdfParams,
      })
    ).close();

    // and through the command: a wrong passphrase is exit 5 and is not echoed
    const wrong = "a different passphrase";
    const bad = await hades(h.home, ["audit", "verify", "--passphrase-stdin", "--json"], {
      io: { stdin: [wrong] },
    });
    expect(bad.code).toBe(ExitCode.denied);
    expect(bad.out + bad.err).not.toContain(wrong);
    const good = await hades(h.home, ["audit", "verify", "--passphrase-stdin"], {
      io: { stdin: [PASS] },
    });
    expect(good.code).toBe(0);
    expect(good.out).toContain("audit chain verified");
    expect(good.out).toMatch(/head \d+:[a-f0-9]{64}/);
  });

  it("asks twice at a terminal, without echo, and refuses two different answers", async () => {
    const ok = await hades(h.home, ["init"], { io: { interactive: true, secrets: [PASS, PASS] } });
    expect(ok.code).toBe(0);
    expect(ok.io.prompts).toHaveLength(2);
    expect(ok.out + ok.err).not.toContain(PASS);
    const other = makeHome();
    try {
      const bad = await hades(other.home, ["init"], {
        io: { interactive: true, secrets: [PASS, `${PASS}!`] },
      });
      expect(bad.code).toBe(2);
      expect(existsSync(other.paths.config)).toBe(false);
    } finally {
      other.cleanup();
    }
  });

  it("refuses with no terminal and no --passphrase-stdin, a short passphrase, or a second init", async () => {
    const none = await hades(h.home, ["init"]);
    expect(none.code).toBe(2);
    expect(none.err).toContain("--passphrase-stdin");
    const short = await hades(h.home, ["init", "--passphrase-stdin"], { io: { stdin: ["short"] } });
    expect(short.code).toBe(2);
    expect(existsSync(h.paths.config)).toBe(false);
    expect(existsSync(join(h.home, "vault"))).toBe(false);
    await initHome(h);
    const again = await hades(h.home, ["init", "--passphrase-stdin"], { io: { stdin: [PASS] } });
    expect(again.code).toBe(1);
    expect(again.err).toContain("already set up");
    const org = await hades(makeHome().home, ["init", "--passphrase-stdin", "--approver", "org"], {
      io: { stdin: [PASS] },
    });
    expect(org.code).toBe(2);
  });
});

describe("hades doctor", () => {
  it("is exit 3 before init and exit 0 after, with vaultd a warning", async () => {
    const before = await hades(h.home, ["doctor"]);
    expect(before.code).toBe(ExitCode.notInitialised);
    expect(before.out).toMatch(/\[FAIL\]\s+config/);
    await initHome(h);
    const after = await hades(h.home, ["doctor", "--json"]);
    expect(after.code).toBe(0);
    const checks = after.json().result?.checks as { id: string; status: string }[];
    const by = Object.fromEntries(checks.map((c) => [c.id, c.status]));
    expect(by).toMatchObject({
      node: "ok",
      sqlite: "ok",
      config: "ok",
      vault: "ok",
      "config-secrets": "ok",
      vaultd: "warn",
    });
    if (process.platform !== "win32") expect(by.permissions).toBe("ok");
  });

  it("warns when the config holds something shaped like a secret, and when the home is open to others", async () => {
    const fake = ["sk", "live", "FAKE".repeat(6)].join("_");
    await initHome(h, ["--workspace", join(h.home, fake)]);
    const r = await hades(h.home, ["doctor", "--json"]);
    const by = Object.fromEntries(
      (r.json().result?.checks as { id: string; status: string }[]).map((c) => [c.id, c.status]),
    );
    expect(by["config-secrets"]).toBe("warn");
    if (process.platform !== "win32") {
      const { chmodSync } = await import("node:fs");
      chmodSync(h.paths.config, 0o644);
      const loose = await hades(h.home, ["doctor", "--json"]);
      const by2 = Object.fromEntries(
        (loose.json().result?.checks as { id: string; status: string }[]).map((c) => [
          c.id,
          c.status,
        ]),
      );
      expect(by2.permissions).toBe("warn");
    }
  });
});

describe("interactive guards without a terminal", () => {
  it("never reads a secret from a pipe for approvals, resets or budgets", async () => {
    await initHome(h);
    for (const argv of [
      ["approve", "card_x"],
      ["kill", "reset"],
      ["budget", "set", "software-development", "5"],
    ]) {
      const r = await hades(h.home, argv, {
        io: { interactive: false, secrets: [PASS], stdin: [PASS] },
      });
      // not initialised for vaultd yet or denied: either way never a successful approval
      expect([ExitCode.denied, ExitCode.unavailable], argv.join(" ")).toContain(r.code);
      expect(r.io.prompts, argv.join(" ")).toEqual([]);
    }
    expect(fakeIo().interactive).toBe(false);
  });
});
