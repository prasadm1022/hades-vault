import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuditPort } from "@hades/schemas";
import {
  PassphraseWrapper,
  Vault,
  generateRecoveryKey,
  isVaultError,
  marker,
  unsafeTestKdfParams,
} from "../src/index";

const PASS = "correct horse battery staple";
// Assembled at run time so no complete token-shaped literal sits in the source.
const TOKEN = ["gh", "p_Zq9XyW8vU7tS6rQ5pO4nM3lK2jI1hG0fEdCb"].join("");
const kdf = { unsafeTestKdf: unsafeTestKdfParams } as const;
const ctx = { actor: "vaultd:test" };

let root: string;
let dir: string;
const opened: Vault[] = [];
const track = <T extends Vault>(v: T): T => {
  opened.push(v);
  return v;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hv-vault-"));
  dir = join(root, "vault"); // does not exist yet: create makes it
});
afterEach(() => {
  for (const v of opened.splice(0)) v.close();
  rmSync(root, { recursive: true, force: true });
});

const create = async (extra: Record<string, unknown> = {}) => {
  const made = await Vault.create({ dir, passphrase: PASS, ...kdf, ...extra });
  track(made.vault);
  return made;
};
const open = async (unlock: Parameters<typeof Vault.open>[0]["unlock"] = { passphrase: PASS }) =>
  track(await Vault.open({ dir, unlock, ...kdf }));

function allFiles(d: string): string[] {
  return readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? allFiles(join(d, e.name)) : [join(d, e.name)],
  );
}
/** Every byte in the vault directory (database, WAL, keystore, blobs) as one latin1 string. */
const onDisk = (): string =>
  allFiles(dir)
    .map((f) => readFileSync(f).toString("latin1"))
    .join("\n");

describe("create", () => {
  it("makes the folder layout, keystore and database, and hands back a recovery key once", async () => {
    const { vault, recoveryKey } = await create();
    expect(recoveryKey).toMatch(/^([0-9A-Z]{4}-){8}[0-9A-Z]{4}$/);
    expect(vault.locked).toBe(false);
    expect(existsSync(join(dir, "keystore.json"))).toBe(true);
    expect(existsSync(join(dir, "vault.sqlite"))).toBe(true);
    expect(existsSync(join(dir, "blobs"))).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, "blobs")).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, "keystore.json")).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "vault.sqlite")).mode & 0o777).toBe(0o600);
    }
    const ks = JSON.parse(readFileSync(join(dir, "keystore.json"), "utf8")) as { vaultId: string };
    expect(vault.id).toBe(ks.vaultId);
    expect(vault.audit.list().map((e) => e.action)).toEqual(["vault.create"]);
    expect(vault.db.schemaVersion("audit")).toBeGreaterThan(0);
    expect(vault.db.schemaVersion("secrets")).toBeGreaterThan(0);
    // The recovery key is not stored anywhere on disk.
    expect(onDisk()).not.toContain(recoveryKey.replace(/-/g, ""));
    expect(onDisk()).not.toContain(PASS);
  });

  it("refuses a directory that already holds a vault, and leaves that vault intact", async () => {
    const { vault } = await create();
    await vault.secrets.put("a/b", "value-0123456789", {}, ctx);
    vault.close();
    const e = await Vault.create({ dir, passphrase: "another passphrase", ...kdf }).catch(
      (x: unknown) => x,
    );
    expect(isVaultError(e, "EXISTS")).toBe(true);
    const again = await open();
    expect(await again.secrets.list({}, ctx)).toHaveLength(1);
  });

  it("rejects a short passphrase without leaving files behind", async () => {
    const e = await Vault.create({ dir, passphrase: "short", ...kdf }).catch((x: unknown) => x);
    expect(isVaultError(e, "INVALID")).toBe(true);
    expect(existsSync(join(dir, "keystore.json"))).toBe(false);
    expect(existsSync(join(dir, "vault.sqlite"))).toBe(false);
    await create(); // The directory is still usable.
  });

  it("cleans up a vault whose setup fails half way", async () => {
    const e = await Vault.create({ dir, passphrase: PASS, ...kdf, checkpointEvery: 0 }).catch(
      (x: unknown) => x,
    );
    expect(isVaultError(e, "INVALID")).toBe(true);
    expect(existsSync(join(dir, "keystore.json"))).toBe(false);
    expect(existsSync(join(dir, "vault.sqlite"))).toBe(false);
  });
});

describe("integration: init, unlock, store a secret, write a blob, audit, reopen", () => {
  it("survives lock and reopen with the passphrase, then the recovery key", async () => {
    const { vault, recoveryKey } = await create();
    const meta = await vault.secrets.put("github/token", TOKEN, { hosts: ["api.github.com"] }, ctx);
    expect(meta.handle).toBe("hv-secret://github/token");
    expect(JSON.stringify(meta)).not.toContain(TOKEN);
    const address = vault.blobs.put("artifact: quarterly report draft");
    await vault.audit.append({
      actor: "org",
      action: "ticket.closed",
      subject: "T-1",
      data: { n: 1 },
    });
    const countBefore = vault.audit.count();
    vault.close();

    const second = await open();
    expect(
      await second.secrets.resolveForHost(meta.handle, "api.github.com", { actor: "egress" }),
    ).toBe(TOKEN);
    expect(second.blobs.get(address).toString()).toBe("artifact: quarterly report draft");
    const verdict = second.audit.verifyChain();
    expect(verdict.ok).toBe(true);
    const actions = second.audit.list({ limit: 1000 }).map((e) => e.action);
    expect(actions).toContain("ticket.closed");
    expect(actions).toContain("vault.lock");
    expect(actions).toContain("vault.unlock");
    expect(second.audit.count()).toBeGreaterThan(countBefore);
    expect((await second.secrets.list({}, ctx)).map((m) => m.path)).toEqual(["github/token"]);
    second.close();

    const third = await open({ recoveryKey });
    expect(third.audit.list({ limit: 1000 }).at(-1)).toMatchObject({
      action: "vault.unlock",
      data: { method: "recovery-key" },
    });
    expect(third.audit.verifyChain().ok).toBe(true);
    third.close();

    // And through an explicit wrapper (the seam for an OS keychain).
    const wrapper = new PassphraseWrapper(PASS, {
      params: unsafeTestKdfParams,
      unsafeTestKdf: unsafeTestKdfParams,
    });
    const fourth = await open({ wrapper });
    expect(fourth.locked).toBe(false);
  });

  it("implements AuditPort", async () => {
    const { vault } = await create();
    const port: AuditPort = vault.audit;
    const entry = await port.append({
      actor: "gateway",
      action: "gateway.allow",
      data: { ok: true },
    });
    expect(entry.seq).toBe(2);
    expect(entry.prevHash).toBe(vault.audit.get(1)?.hash);
  });

  it("wires the scrubber: stored values are redacted everywhere, now and after reopen", async () => {
    const { vault } = await create();
    await vault.secrets.put("github/token", TOKEN, {}, ctx);
    expect(vault.scrubber.scrub(`x ${TOKEN} y`)).toBe(`x ${marker("vault-secret")} y`);
    // The audit log sanitises through it before hashing: the value never reaches the chain.
    const e = await vault.audit.append({
      actor: "runtime",
      action: "tool.output",
      subject: `ref ${TOKEN}`,
      data: { text: `leaked ${TOKEN}`, nested: [{ k: TOKEN }] },
    });
    expect(JSON.stringify(e)).not.toContain(TOKEN);
    expect(e.data).toEqual({
      text: `leaked ${marker("vault-secret")}`,
      nested: [{ k: marker("vault-secret") }],
    });
    expect(vault.audit.verifyChain().ok).toBe(true);
    vault.close();

    const again = await open();
    expect(again.scrubber.trackedCount).toBe(1);
    expect(again.scrubber.scrub(TOKEN)).toBe(marker("vault-secret"));
  });

  it("keeps redacting a rotated-out or deleted value in this session", async () => {
    const { vault } = await create();
    const m = await vault.secrets.put("svc/key", "old-value-0123456789", {}, ctx);
    await vault.secrets.rotate(m.handle, "new-value-9876543210", ctx);
    await vault.secrets.delete(m.handle, ctx);
    expect(vault.scrubber.scrub("old-value-0123456789 new-value-9876543210")).toBe(
      `${marker("vault-secret")} ${marker("vault-secret")}`,
    );
  });
});

describe("what is encrypted at rest", () => {
  it("never writes a secret value, a passphrase, blob content or audit data in the clear", async () => {
    const { vault } = await create();
    await vault.secrets.put("github/token", TOKEN, { hosts: ["api.github.com"] }, ctx);
    vault.blobs.put("BLOB-PLAINTEXT-MARKER-4242");
    await vault.audit.append({
      actor: "org",
      action: "demo.event",
      subject: "T-9",
      data: { note: "AUDIT-DATA-MARKER-7777" },
    });
    for (const phase of ["open", "closed"]) {
      const bytes = onDisk();
      for (const hidden of [
        TOKEN,
        PASS,
        "BLOB-PLAINTEXT-MARKER-4242",
        "AUDIT-DATA-MARKER-7777",
        "api.github.com",
      ]) {
        expect(bytes.includes(hidden), `${phase}: ${hidden}`).toBe(false);
      }
      // These are plaintext today and the README says so.
      expect(bytes).toContain("github/token");
      expect(bytes).toContain("demo.event");
      expect(bytes).toContain("T-9");
      vault.close();
    }
  });
});

describe("a rolled-back secret row, with the whole vault wired (F17)", () => {
  // Names that look like AWS access key ids, built at run time. The scrubber rewrites such a name
  // in the audit subject, so both secrets below end up with one and the same stored subject.
  const nameA = `aws/${["AK", "IA", "IOSFODNN7EXAMPLE"].join("")}`;
  const nameB = `aws/${["AK", "IA", "ZQXWVUTSRQPONMLK"].join("")}`;
  const HOST = "api.example.com";
  const ROW = "SELECT payload, version FROM secrets WHERE path = ?";
  type Row = { payload: Uint8Array; version: number };

  it("secrets that share a rewritten audit subject do not trip each other, now or after a reopen", async () => {
    const { vault } = await create();
    await vault.secrets.put(nameA, TOKEN, { hosts: [HOST] }, ctx);
    await vault.secrets.put(nameB, `${TOKEN}-b`, { hosts: [HOST] }, ctx);
    await vault.secrets.rotate(nameA, `${TOKEN}-a2`, ctx);
    await vault.secrets.rotate(nameA, `${TOKEN}-a3`, ctx); // A is at version 3, B still at 1
    const created = vault.audit.list({ limit: 100 }).filter((e) => e.action === "secret.create");
    expect(created).toHaveLength(2);
    expect(created[0]!.subject).toBe(created[1]!.subject); // the premise: a shared subject
    expect(created[0]!.subject).toContain("[REDACTED:aws-access-key-id]");
    expect(await vault.secrets.resolveForHost(nameB, HOST, ctx)).toBe(`${TOKEN}-b`);
    expect(await vault.secrets.resolveForHost(nameA, HOST, ctx)).toBe(`${TOKEN}-a3`);
    vault.close();

    const again = await open(); // attaching every row to the scrubber checks each against the log
    expect(await again.secrets.resolveForHost(nameB, HOST, ctx)).toBe(`${TOKEN}-b`);
    expect((await again.secrets.list({}, ctx)).map((m) => [m.version])).toEqual([[3], [1]]);
  });

  it("the narrowing of a host binding survives a restored payload, with or without its version, and a reopen", async () => {
    const { vault } = await create();
    const m = await vault.secrets.put("svc/api", TOKEN, { hosts: [HOST, "old.example.com"] }, ctx);
    const wide = vault.db.get<Row>(ROW, "svc/api")!;
    const wideRow = { payload: Buffer.from(wide.payload), version: Number(wide.version) };
    await vault.secrets.setHosts(m.handle, [HOST], ctx);
    const ask = (host: string) =>
      vault.secrets.resolveForHost(m.handle, host, ctx).then(
        () => "ok",
        (e: unknown) => (isVaultError(e) ? e.code : "other"),
      );

    vault.db.run("UPDATE secrets SET payload = ? WHERE path = 'svc/api'", wideRow.payload);
    expect(await ask("old.example.com")).toBe("INTEGRITY"); // payload alone: fails authentication
    vault.db.run(
      "UPDATE secrets SET payload = ?, version = ? WHERE path = 'svc/api'",
      wideRow.payload,
      wideRow.version,
    );
    expect(await ask("old.example.com")).toBe("INTEGRITY"); // the whole row: the audit log refuses
    expect(await ask(HOST)).toBe("INTEGRITY");
    vault.close();

    // The vault does not open at all while the row is wrong, and says why.
    const e = await Vault.open({ dir, unlock: { passphrase: PASS }, ...kdf }).catch(
      (x: unknown) => x,
    );
    expect(isVaultError(e, "INTEGRITY")).toBe(true);
    expect((e as Error).message).toMatch(/older than the audit log/);
    expect((e as Error).message).not.toContain(TOKEN);
  });

  it("one rolled-back secret leaves the other usable until the vault is reopened", async () => {
    const { vault } = await create();
    await vault.secrets.put(nameA, TOKEN, { hosts: [HOST] }, ctx);
    await vault.secrets.put(nameB, `${TOKEN}-b`, { hosts: [HOST] }, ctx);
    const old = vault.db.get<Row>(ROW, nameA)!;
    await vault.secrets.rotate(nameA, `${TOKEN}-a2`, ctx);
    vault.db.run(
      "UPDATE secrets SET payload = ?, version = ? WHERE path = ?",
      old.payload,
      1,
      nameA,
    );
    const refused = await vault.secrets.resolveForHost(nameA, HOST, ctx).catch((x: unknown) => x);
    expect(isVaultError(refused, "INTEGRITY")).toBe(true);
    expect(await vault.secrets.resolveForHost(nameB, HOST, ctx)).toBe(`${TOKEN}-b`);
  });
});

describe("lock", () => {
  it("zeroes the keys: every store throws LOCKED and the scrubber forgets the values", async () => {
    const { vault } = await create();
    const m = await vault.secrets.put("github/token", TOKEN, { hosts: ["api.github.com"] }, ctx);
    const address = vault.blobs.put("blob");
    vault.lock();
    vault.lock(); // idempotent
    expect(vault.locked).toBe(true);
    const code = async (p: () => unknown): Promise<string> =>
      Promise.resolve()
        .then(p)
        .then(
          () => "ok",
          (e: unknown) => (isVaultError(e) ? e.code : String(e)),
        );
    expect(await code(() => vault.secrets.resolveForHost(m.handle, "api.github.com", ctx))).toBe(
      "LOCKED",
    );
    expect(await code(() => vault.secrets.put("x/y", "value-0123456789", {}, ctx))).toBe("LOCKED");
    expect(await code(() => vault.blobs.get(address))).toBe("LOCKED");
    expect(await code(() => vault.blobs.put("more"))).toBe("LOCKED");
    expect(await code(() => vault.audit.append({ actor: "a", action: "b" }))).toBe("LOCKED");
    expect(await code(() => vault.audit.verifyChain())).toBe("LOCKED");
    expect(vault.scrubber.trackedCount).toBe(0);
    expect(vault.scrubber.scrub(TOKEN)).toBe(marker("github-pat")); // Shape rules still apply.
    vault.close();
    vault.close(); // idempotent
  });

  it("writes vault.lock to the log first", async () => {
    const { vault } = await create();
    vault.close();
    const again = await open();
    const actions = again.audit.list({ limit: 100 }).map((e) => e.action);
    expect(actions).toEqual(["vault.create", "vault.lock", "vault.unlock"]);
  });
});

describe("failed opens", () => {
  it("a wrong passphrase or recovery key gives the generic error and writes nothing", async () => {
    const { vault } = await create();
    vault.close();
    const bad = async (unlock: Parameters<typeof Vault.open>[0]["unlock"]) => {
      const e = await Vault.open({ dir, unlock, ...kdf }).catch((x: unknown) => x);
      expect(isVaultError(e, "UNLOCK_FAILED")).toBe(true);
      expect((e as Error).message).toBe("could not unlock the vault");
    };
    await bad({ passphrase: "wrong passphrase here" });
    await bad({ recoveryKey: generateRecoveryKey().text }); // Well formed, but not this vault's.
    const typo = await Vault.open({
      dir,
      unlock: { recoveryKey: "0000-0000-0000-0000-0000-0000-0000-0000-0000" },
      ...kdf,
    }).catch((x: unknown) => x);
    expect(isVaultError(typo, "INVALID")).toBe(true); // Fails the checksum before any unlocking.
    const good = await open();
    // Only the three real events: create, lock, unlock. The failures left no trace in the log
    // (it is encrypted, and a failed unlock has no key to write with) and no handle behind.
    expect(good.audit.list({ limit: 100 }).map((e) => e.action)).toEqual([
      "vault.create",
      "vault.lock",
      "vault.unlock",
    ]);
  });

  it("a missing, damaged or tampered keystore is refused", async () => {
    const missing = await Vault.open({
      dir: join(root, "nowhere"),
      unlock: { passphrase: PASS },
      ...kdf,
    }).catch((x: unknown) => x);
    expect(isVaultError(missing, "NOT_FOUND")).toBe(true);

    const { vault } = await create();
    vault.close();
    const path = join(dir, "keystore.json");
    const original = readFileSync(path, "utf8");

    writeFileSync(path, "{ not json");
    const garbage = await Vault.open({ dir, unlock: { passphrase: PASS }, ...kdf }).catch(
      (x: unknown) => x,
    );
    expect(isVaultError(garbage, "INVALID")).toBe(true);

    const ks = JSON.parse(original) as { vaultId: string };
    writeFileSync(path, original.replace(ks.vaultId, "f".repeat(32))); // Moved to another vault id.
    const moved = await Vault.open({ dir, unlock: { passphrase: PASS }, ...kdf }).catch(
      (x: unknown) => x,
    );
    expect(isVaultError(moved, "UNLOCK_FAILED")).toBe(true);

    writeFileSync(path, original);
    await open(); // Restored: opens again.
  });

  it("sub-floor KDF parameters are refused without the test token", async () => {
    const { vault } = await create();
    vault.close();
    const e = await Vault.open({ dir, unlock: { passphrase: PASS } }).catch((x: unknown) => x);
    expect(isVaultError(e, "KDF_BELOW_FLOOR")).toBe(true);
  });
});
