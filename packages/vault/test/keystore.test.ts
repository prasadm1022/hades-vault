import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Domain } from "@hades/schemas";
import { aeadDecrypt, aeadEncrypt } from "../src/crypto";
import { isVaultError } from "../src/errors";
import { unsafeTestKdfParams } from "../src/kdf";
import {
  KeyRing,
  PassphraseWrapper,
  RecoveryKeyWrapper,
  deriveSubKey,
  newKeystore,
  readKeystore,
  rewrap,
  unwrapMaster,
  writeKeystore,
} from "../src/keystore";
import { formatRecoveryKey, generateRecoveryKey, parseRecoveryKey } from "../src/recovery";

const now = new Date("2026-01-01T00:00:00Z");
const pw = (p: string) =>
  new PassphraseWrapper(p, { params: unsafeTestKdfParams, unsafeTestKdf: unsafeTestKdfParams });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hv-ks-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function expectUnlockFailed(p: Promise<unknown>) {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(isVaultError(e, "UNLOCK_FAILED")).toBe(true);
  expect((e as Error).message).toBe("could not unlock the vault");
}

describe("recovery key", () => {
  it("is 160 bits in nine groups of four with a checksum", () => {
    const { text, bytes } = generateRecoveryKey();
    expect(bytes.length).toBe(20);
    expect(text).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){8}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(parseRecoveryKey(text).equals(bytes)).toBe(true);
    expect(parseRecoveryKey(text.toLowerCase().replace(/-/g, " ")).equals(bytes)).toBe(true);
  });
  it("catches typos with the checksum", () => {
    const text = formatRecoveryKey(Buffer.alloc(20, 0xab));
    const chars = text.split("");
    const i = chars.findIndex((c) => c !== "-");
    chars[i] = chars[i] === "Z" ? "Y" : "Z";
    expect(() => parseRecoveryKey(chars.join(""))).toThrow(/checksum/);
    expect(() => parseRecoveryKey(text.slice(0, -1))).toThrow(/length/);
    expect(() => parseRecoveryKey(text.replace(/.$/, "U"))).toThrow(/invalid character/);
  });
});

describe("keystore", () => {
  it("unlocks with the passphrase or the recovery key to the same master", async () => {
    const rk = generateRecoveryKey();
    const { ks, master } = await newKeystore(
      [pw("correct horse battery"), new RecoveryKeyWrapper(rk.text)],
      now,
    );
    writeKeystore(dir, ks);
    const loaded = readKeystore(dir);
    expect((await unwrapMaster(loaded, pw("correct horse battery"))).equals(master)).toBe(true);
    expect((await unwrapMaster(loaded, new RecoveryKeyWrapper(rk.text))).equals(master)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(join(dir, "keystore.json")).mode & 0o777).toBe(0o600);
    }
    // The file holds no key material in the clear.
    expect(readFileSync(join(dir, "keystore.json"), "utf8")).not.toContain(
      master.toString("base64"),
    );
  });

  it("wrong passphrase and wrong recovery key give the same generic error", async () => {
    const { ks } = await newKeystore(
      [pw("correct horse battery"), new RecoveryKeyWrapper(generateRecoveryKey().text)],
      now,
    );
    await expectUnlockFailed(unwrapMaster(ks, pw("correct horse batterz")));
    await expectUnlockFailed(unwrapMaster(ks, new RecoveryKeyWrapper(generateRecoveryKey().text)));
    // A damaged wrapped key is indistinguishable from a wrong passphrase.
    const rec = ks.wrappers[0]!;
    const bytes = Buffer.from(rec.wrapped, "base64");
    bytes[20]! ^= 1;
    const damaged = { ...ks, wrappers: [{ ...rec, wrapped: bytes.toString("base64") }] };
    await expectUnlockFailed(unwrapMaster(damaged, pw("correct horse battery")));
    // So is a wrapped key moved to another vault id.
    await expectUnlockFailed(
      unwrapMaster({ ...ks, vaultId: "f".repeat(32) }, pw("correct horse battery")),
    );
  });

  it("refuses sub-floor KDF parameters read from the file without the test token", async () => {
    const { ks } = await newKeystore([pw("correct horse battery")], now);
    const e = await unwrapMaster(ks, new PassphraseWrapper("correct horse battery")).catch(
      (x: unknown) => x,
    );
    expect(isVaultError(e, "KDF_BELOW_FLOOR")).toBe(true);
  });

  it("refuses to create with a sub-floor KDF or a short passphrase", async () => {
    await expect(
      newKeystore(
        [new PassphraseWrapper("correct horse battery", { params: unsafeTestKdfParams })],
        now,
      ),
    ).rejects.toThrow(/below the floor/);
    await expect(newKeystore([pw("short")], now)).rejects.toThrow(/at least 8/);
  });

  it("passphrase change re-wraps the master only", async () => {
    const rk = generateRecoveryKey();
    const { ks, master } = await newKeystore(
      [pw("old passphrase"), new RecoveryKeyWrapper(rk.text)],
      now,
    );
    const ring = new KeyRing(master, ks.vaultId);
    const ct = aeadEncrypt(ring.key("secrets"), Buffer.from("data"), "aad");
    const recRecord = ks.wrappers.find((w) => w.kind === "recovery-key");
    const next = await rewrap(ks, master, pw("new passphrase"), new Date("2026-02-01T00:00:00Z"));
    expect(next.vaultId).toBe(ks.vaultId);
    expect(next.wrappers.find((w) => w.kind === "recovery-key")).toEqual(recRecord);
    await expectUnlockFailed(unwrapMaster(next, pw("old passphrase")));
    const m2 = await unwrapMaster(next, pw("new passphrase"));
    expect(m2.equals(master)).toBe(true);
    // Data encrypted before the change still decrypts.
    expect(aeadDecrypt(new KeyRing(m2, ks.vaultId).key("secrets"), ct, "aad").toString()).toBe(
      "data",
    );
  });

  it("rejects a malformed keystore file", () => {
    writeFileSync(join(dir, "keystore.json"), "{nope");
    expect(() => readKeystore(dir)).toThrow(/not valid JSON/);
    writeFileSync(join(dir, "keystore.json"), JSON.stringify({ format: "x" }));
    expect(() => readKeystore(dir)).toThrow(/validation/);
    rmSync(join(dir, "keystore.json"));
    expect(() => readKeystore(dir)).toThrow(/no keystore/);
  });
});

describe("domain keys", () => {
  const master = Buffer.alloc(32, 9);
  it("are distinct, deterministic and bound to the vault id", () => {
    const ring = new KeyRing(master, "a".repeat(32));
    const keys = Domain.options.map((d) => ring.key(d).toString("hex"));
    expect(new Set(keys).size).toBe(Domain.options.length);
    expect(keys).not.toContain(master.toString("hex"));
    expect(new KeyRing(master, "a".repeat(32)).key("memory").equals(ring.key("memory"))).toBe(true);
    expect(new KeyRing(master, "b".repeat(32)).key("memory").equals(ring.key("memory"))).toBe(
      false,
    );
  });
  it("one domain key cannot decrypt another domain's data", () => {
    const ring = new KeyRing(master, "a".repeat(32));
    const ct = aeadEncrypt(ring.key("secrets"), Buffer.from("x"), "aad");
    for (const d of Domain.options.filter((d) => d !== "secrets")) {
      expect(() => aeadDecrypt(ring.key(d), ct, "aad")).toThrow();
    }
  });
  it("sub-keys derive from the domain key alone", () => {
    const ring = new KeyRing(master, "a".repeat(32));
    expect(
      ring
        .key("audit", "checkpoint")
        .equals(deriveSubKey(ring.key("audit"), "audit", "checkpoint")),
    ).toBe(true);
    expect(ring.key("audit", "checkpoint").equals(ring.key("audit"))).toBe(false);
  });
  it("zeroize wipes keys and locks the ring", () => {
    const ring = new KeyRing(master, "a".repeat(32));
    const k = ring.key("memory");
    ring.zeroize();
    expect(k.every((b) => b === 0)).toBe(true);
    expect(ring.locked).toBe(true);
    expect(() => ring.key("memory")).toThrow(/locked/);
    expect(() => ring.master()).toThrow(/locked/);
  });
});
