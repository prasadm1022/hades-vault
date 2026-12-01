/**
 * `hades audit check` against a real vault made with the test KDF: an honest log passes, and each
 * way the log, the budgets or the books can be wrong gives the exit code the README promises.
 * No vaultd is needed: the check opens the vault itself, read-only, like `audit verify`.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { buildSampleLedger } from "@hades/finance";
import { SqliteOrgStore, usd } from "@hades/org";
import type { AuditReport } from "@hades/packs";
import { hashArgs } from "@hades/schemas";
import { unsafeTestKdfParams, Vault } from "@hades/vault";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditCheckExit } from "../src/auditcheck";
import { ExitCode, HadesConfig } from "../src";
import { PASS, hades, initHome, makeHome, type Home } from "./helpers";

let h: Home;
let vaultDir: string;
beforeEach(async () => {
  h = makeHome();
  await initHome(h);
  vaultDir = HadesConfig.parse(JSON.parse(readFileSync(h.paths.config, "utf8"))).vaultDir;
});
afterEach(() => h.cleanup());

async function withVault<T>(fn: (v: Vault) => Promise<T>): Promise<T> {
  const v = await Vault.open({
    dir: vaultDir,
    unlock: { passphrase: PASS },
    unsafeTestKdf: unsafeTestKdfParams,
  });
  try {
    return await fn(v);
  } finally {
    v.close();
  }
}

const ARGS = { build: "b1" };
const HASH = hashArgs("deploy.staging", ARGS);

/** The entries vaultd writes for one approved, reserved call, in the order it writes them. */
async function approvedDeploy(v: Vault, id: string): Promise<void> {
  const a = (action: string, data: Record<string, unknown>) =>
    v.audit.append({ actor: "vaultd", action, data });
  await a("approval.approved", { cardId: `card-${id}` });
  await a("receipt.minted", {
    receiptId: id,
    tool: "deploy.staging",
    argsHash: HASH,
    class: "cloud-resource",
    cardId: `card-${id}`,
  });
  await a("approval.redeemed", { receiptId: id, cardId: `card-${id}` });
  await a("receipt.consumed", { receiptId: id, tool: "deploy.staging", argsHash: HASH });
  await a("gateway.allow", {
    tool: "deploy.staging",
    class: "cloud-resource",
    argsHash: HASH,
    receiptId: id,
    cardId: `card-${id}`,
  });
  await a("gateway.executed", { tool: "deploy.staging", class: "cloud-resource", receiptId: id });
}

const check = (extra: string[] = []) =>
  hades(h.home, ["audit", "check", "--passphrase-stdin", "--json", ...extra], {
    io: { stdin: [PASS] },
  });

type Doc = { checks: { id: string; status: string; problems: string[] }[] } & Record<
  string,
  unknown
>;
const statusOf = (doc: Doc, id: string) => doc.checks.find((c) => c.id === id)?.status;

/** Drop the append-only triggers so the test can do what an attacker with the file could. */
function tamper(sql: string): void {
  const db = new DatabaseSync(join(vaultDir, "vault.sqlite"));
  try {
    for (const t of ["audit_no_update", "audit_no_delete"]) db.exec(`DROP TRIGGER IF EXISTS ${t}`);
    db.exec(sql);
  } finally {
    db.close();
  }
}

describe("hades audit check", () => {
  it("passes on an honest vault, with the four checks in order, and exits 0", async () => {
    await withVault((v) => approvedDeploy(v, "r1"));
    const r = await check();
    expect(r.code, r.out + r.err).toBe(0);
    const doc = r.json();
    expect(doc).toMatchObject({ ok: true, exit: 0, command: "audit check" });
    const res = doc.result as unknown as Doc;
    expect(res.checks.map((c) => `${c.id}:${c.status}`)).toEqual([
      "audit-chain:pass",
      "receipts:pass",
      "budget-invariants:pass",
      "ledger-balance:pass",
    ]);
    expect(res.coverage).toMatchObject({ ok: true, externalWrites: 1, covered: 1 });
    expect(r.out).not.toContain(PASS);
    // a check never creates a company or a ledger
    expect(existsSync(h.paths.orgDb)).toBe(false);
    // the human form says what it covered
    const human = await hades(h.home, ["audit", "check", "--passphrase-stdin"], {
      io: { stdin: [PASS] },
    });
    expect(human.code).toBe(0);
    expect(human.out).toMatch(/^Audit passed at /);
    expect(human.out).toContain("PASS  Audit chain verifies");
    expect(human.out).toContain("no ledger snapshot");
  });

  it("fails with exit 8 on a tampered chain, names the entry, and `verify` still says 6", async () => {
    const seq = await withVault(async (v) => {
      await approvedDeploy(v, "r1");
      return (await v.audit.append({ actor: "vaultd", action: "note", data: {} })).seq;
    });
    tamper(`UPDATE audit SET actor = 'mallory' WHERE seq = ${seq}`);
    const r = await check();
    expect(r.code).toBe(ExitCode.auditFailed);
    const doc = r.json();
    expect(doc).toMatchObject({ ok: false, exit: 8 });
    const res = doc.result as unknown as Doc;
    expect(statusOf(res, "audit-chain")).toBe("fail");
    expect(res.checks[0]?.problems.join(" ")).toContain(`broken at entry ${seq}`);
    // the same home through the older command: the documented "tampered" code
    const verify = await hades(h.home, ["audit", "verify", "--passphrase-stdin"], {
      io: { stdin: [PASS] },
    });
    expect(verify.code).toBe(ExitCode.tampered);
  });

  it("fails on a deleted entry, and on an anchor the log no longer matches", async () => {
    const seq = await withVault(async (v) => {
      await approvedDeploy(v, "r1");
      return (await v.audit.append({ actor: "vaultd", action: "note", data: {} })).seq;
    });
    // an anchor for a head the log never had
    const bogus = await check(["--anchor", `${seq}:${"0".repeat(64)}`]);
    expect(bogus.code).toBe(ExitCode.auditFailed);
    expect(statusOf(bogus.json().result as unknown as Doc, "audit-chain")).toBe("fail");
    tamper(`DELETE FROM audit WHERE seq = ${seq - 2}`);
    const r = await check();
    expect(r.code).toBe(ExitCode.auditFailed);
    expect(statusOf(r.json().result as unknown as Doc, "audit-chain")).toBe("fail");
  });

  it("fails when an external write has no receipt", async () => {
    await withVault(async (v) => {
      await v.audit.append({
        actor: "vaultd",
        action: "gateway.allow",
        data: { tool: "net.fetch", class: "write-external", argsHash: HASH },
      });
    });
    const r = await check();
    expect(r.code).toBe(ExitCode.auditFailed);
    const res = r.json().result as unknown as Doc;
    expect(statusOf(res, "receipts")).toBe("fail");
    expect(statusOf(res, "audit-chain")).toBe("pass");
    expect(res.checks.find((c) => c.id === "receipts")?.problems.join(" ")).toContain(
      "has no receipt",
    );
  });

  it("adds vaultd's receipt coverage: a reserved action with no card fails even with a receipt", async () => {
    await withVault(async (v) => {
      const a = (action: string, data: Record<string, unknown>) =>
        v.audit.append({ actor: "vaultd", action, data });
      await a("receipt.minted", {
        receiptId: "r9",
        tool: "deploy.staging",
        argsHash: HASH,
        class: "cloud-resource",
      });
      await a("receipt.consumed", { receiptId: "r9", tool: "deploy.staging", argsHash: HASH });
      await a("gateway.allow", {
        tool: "deploy.staging",
        class: "cloud-resource",
        argsHash: HASH,
        receiptId: "r9",
      });
    });
    const r = await check();
    expect(r.code).toBe(ExitCode.auditFailed);
    const res = r.json().result as unknown as Doc;
    expect(statusOf(res, "receipts")).toBe("fail");
    expect(res.checks.find((c) => c.id === "receipts")?.problems.join(" ")).toContain(
      "without an approval card",
    );
    expect(res.coverage).toMatchObject({ ok: false });
  });

  it("fails when a budget envelope was overspent", async () => {
    const store = new SqliteOrgStore(h.paths.orgDb);
    store.budgets.put({
      id: "bg_marketing_2026-11",
      scope: "marketing",
      period: "2026-11",
      allocated: usd(10n),
      spent: usd(99n),
      movedNetMinor: "0",
    });
    store.close();
    const r = await check();
    expect(r.code).toBe(ExitCode.auditFailed);
    const res = r.json().result as unknown as Doc;
    expect(statusOf(res, "budget-invariants")).toBe("fail");
    expect(res.checks.find((c) => c.id === "budget-invariants")?.problems.join(" ")).toContain(
      "spent exceeds",
    );
  });

  it("checks a real ledger snapshot, and exits 9 when the books cannot be read", async () => {
    const file = join(h.home, "ledger.json");
    writeFileSync(file, buildSampleLedger().exportSnapshot());
    const ok = await check();
    expect(ok.code, ok.out).toBe(0);
    expect((ok.json().result as { looked: { ledger: string } }).looked.ledger).toBe("checked");

    // one flipped character: the snapshot's own hashes no longer verify, so the check cannot run
    const text = readFileSync(file, "utf8");
    writeFileSync(
      file,
      text.replace(
        /("headHash": ")([0-9a-f])/,
        (_m, p: string, c: string) => p + (c === "0" ? "1" : "0"),
      ),
    );
    const bad = await check();
    expect(bad.code).toBe(ExitCode.auditError);
    const res = bad.json().result as unknown as Doc;
    expect(statusOf(res, "ledger-balance")).toBe("error");
    expect(statusOf(res, "audit-chain")).toBe("pass");
    expect(bad.json()).toMatchObject({ ok: false, exit: 9 });
  });

  it("a failure outranks an error: a broken chain and unreadable books still exit 8", async () => {
    const seq = await withVault(
      async (v) => (await v.audit.append({ actor: "vaultd", action: "note", data: {} })).seq,
    );
    tamper(`UPDATE audit SET actor = 'mallory' WHERE seq = ${seq}`);
    writeFileSync(join(h.home, "ledger.json"), "{ not a snapshot");
    const r = await check();
    expect(r.code).toBe(ExitCode.auditFailed);
    const res = r.json().result as unknown as Doc;
    expect(statusOf(res, "audit-chain")).toBe("fail");
    expect(statusOf(res, "ledger-balance")).toBe("error");
  });

  it("is `denied` for a wrong passphrase (never echoed) and `could not run` for a missing vault", async () => {
    const wrong = "a different passphrase";
    const bad = await hades(h.home, ["audit", "check", "--passphrase-stdin", "--json"], {
      io: { stdin: [wrong] },
    });
    expect(bad.code).toBe(ExitCode.denied);
    expect(bad.out + bad.err).not.toContain(wrong);
    rmSync(vaultDir, { recursive: true, force: true });
    const gone = await check();
    expect(gone.code).toBe(ExitCode.auditError);
    expect(gone.out + gone.err).not.toContain(PASS);
  });

  it("has no way to skip, select or reconfigure a check, and needs a set-up home", async () => {
    for (const extra of [["--only", "receipts"], ["--skip", "ledger-balance"], ["--no-chain"]]) {
      const r = await hades(h.home, ["audit", "check", ...extra], { io: { stdin: [PASS] } });
      expect(r.code, extra.join(" ")).toBe(ExitCode.usage);
    }
    const other = makeHome();
    try {
      const r = await hades(other.home, ["audit", "check", "--json"]);
      expect(r.code).toBe(ExitCode.notInitialised);
    } finally {
      other.cleanup();
    }
  });
});

describe("the exit code of a report", () => {
  const report = (...status: ("pass" | "fail" | "error")[]): AuditReport => ({
    ok: status.every((s) => s === "pass"),
    at: "2026-11-30T12:00:00.000Z",
    checks: status.map((s, i) => ({
      id: (["audit-chain", "receipts", "budget-invariants", "ledger-balance"] as const)[i % 4]!,
      title: "t",
      status: s,
      detail: "d",
      problems: [],
    })),
  });
  it("is 0 only when all four checks ran and passed", () => {
    expect(auditCheckExit(report("pass", "pass", "pass", "pass"))).toBe(0);
    expect(auditCheckExit(report("pass", "pass", "pass"))).toBe(ExitCode.auditError);
    expect(auditCheckExit(report())).toBe(ExitCode.auditError);
    expect(auditCheckExit(report("pass", "fail", "pass", "pass"))).toBe(ExitCode.auditFailed);
    expect(auditCheckExit(report("pass", "error", "pass", "pass"))).toBe(ExitCode.auditError);
    expect(auditCheckExit(report("error", "fail", "pass", "pass"))).toBe(ExitCode.auditFailed);
  });
});
