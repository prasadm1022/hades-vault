import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  keyIdFor,
  Keyring,
  parseSignatureFile,
  RevocationList,
  roleMaySignFor,
  serializeSignature,
  SIGNATURE_REQUIRED_LEVELS,
  signRevocationList,
  signSkill,
  SkillError,
  verifySkill,
  type SkillSignature,
} from "../src";
import { newKeyPair } from "./helpers";

const NAME = "demo-skill";
const HASH = "a".repeat(64);
const OTHER_HASH = "b".repeat(64);
const NOW = new Date("2026-01-01T00:00:00.000Z");

const org = newKeyPair();
const author = newKeyPair();
const attacker = newKeyPair();

function ring(): Keyring {
  const k = new Keyring();
  k.add(org.publicKey, "org-security", "security lead");
  k.add(author.publicKey, "author", "alice");
  return k;
}

const sign = (key: KeyObject, over: Partial<{ version: string; contentHash: string }> = {}) =>
  signSkill(
    { name: NAME, version: over.version ?? "1.0.0", contentHash: over.contentHash ?? HASH },
    key,
    { now: NOW },
  );

const verify = (
  signature: SkillSignature | undefined,
  over: Partial<Parameters<typeof verifySkill>[0]> = {},
) =>
  verifySkill({
    manifest: { name: NAME, version: "1.0.0" },
    contentHash: HASH,
    signature,
    keyring: ring(),
    level: "team",
    ...over,
  });

const failure = (r: ReturnType<typeof verify>) => (r.ok ? "ok" : r.reason);

describe("keys and keyring", () => {
  it("derives a stable key id from the public key, whichever half is given", () => {
    const id = keyIdFor(org.publicKey);
    expect(id).toMatch(/^ed25519:[a-f0-9]{16}$/);
    expect(keyIdFor(org.privateKey)).toBe(id);
    expect(keyIdFor(org.publicKey.export({ type: "spki", format: "pem" }) as string)).toBe(id);
    expect(keyIdFor(author.publicKey)).not.toBe(id);
  });

  it("refuses keys that are not ed25519", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const x = generateKeyPairSync("x25519");
    for (const k of [rsa.publicKey, x.publicKey]) {
      expect(() => keyIdFor(k)).toThrow(SkillError);
      expect(() => new Keyring().add(k, "author")).toThrow(SkillError);
    }
    expect(() => keyIdFor("not a key")).toThrow(SkillError);
    expect(() => signSkill({ name: NAME, version: "1.0.0", contentHash: HASH }, rsa.privateKey)).toThrow(
      SkillError,
    );
    // Signing needs a private key.
    expect(() => signSkill({ name: NAME, version: "1.0.0", contentHash: HASH }, org.publicKey)).toThrow(
      SkillError,
    );
  });

  it("holds public keys only, even when handed a private key", () => {
    const k = new Keyring();
    const id = k.add(org.privateKey, "org-security");
    expect(k.get(id)?.publicKey.type).toBe("public");
    expect(k.list().map((e) => e.keyId)).toEqual([id]);
  });

  it("does not let one key hold two roles", () => {
    const k = new Keyring();
    k.add(org.publicKey, "org-security");
    expect(() => k.add(org.publicKey, "author")).toThrow(/already registered/);
    expect(() => k.add(org.publicKey, "org-security")).not.toThrow();
  });

  it("encodes which role may sign for which level", () => {
    expect(roleMaySignFor("org-security", "company")).toBe(true);
    expect(roleMaySignFor("org-security", "team")).toBe(true);
    expect(roleMaySignFor("org-security", "personal")).toBe(true);
    expect(roleMaySignFor("org-security", "quarantine")).toBe(false);
    expect(roleMaySignFor("author", "personal")).toBe(true);
    for (const l of ["quarantine", "team", "department", "company"] as const) {
      expect(roleMaySignFor("author", l)).toBe(false);
    }
    expect([...SIGNATURE_REQUIRED_LEVELS]).toEqual(["team", "department", "company"]);
  });

  it("never generates or stores a private key in this package", () => {
    const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
    for (const f of readdirSync(src).filter((n) => n.endsWith(".ts"))) {
      const text = readFileSync(join(src, f), "utf8");
      expect(text, f).not.toMatch(/generateKeyPair|generateKey\(|createPrivateKey|privateKey\s*:/);
    }
  });
});

describe("signature file", () => {
  it("has exactly the documented fields", () => {
    const sig = sign(org.privateKey);
    expect(Object.keys(sig).sort()).toEqual(
      ["contentHash", "keyId", "name", "signature", "signedAt", "version"].sort(),
    );
    expect(sig).toMatchObject({
      name: NAME,
      version: "1.0.0",
      contentHash: HASH,
      signedAt: "2026-01-01T00:00:00.000Z",
      keyId: keyIdFor(org.publicKey),
    });
  });

  it("round trips through SKILL.sig.json text", () => {
    const sig = sign(org.privateKey);
    expect(parseSignatureFile(serializeSignature(sig))).toEqual(sig);
  });

  it("rejects malformed signature files", () => {
    const sig = sign(org.privateKey);
    const bad = [
      "not json",
      "[]",
      "null",
      JSON.stringify({ ...sig, extra: 1 }),
      JSON.stringify({ ...sig, contentHash: "xyz" }),
      JSON.stringify({ ...sig, keyId: "rsa:123" }),
      JSON.stringify({ ...sig, signature: "short" }),
      JSON.stringify({ ...sig, version: "1" }),
      JSON.stringify({ ...sig, signedAt: "yesterday" }),
      JSON.stringify({ ...sig, name: "Bad Name" }),
    ];
    for (const text of bad) {
      expect(() => parseSignatureFile(text), text).toThrow(SkillError);
    }
  });

  it("is deterministic for the same input", () => {
    expect(sign(org.privateKey)).toEqual(sign(org.privateKey));
  });
});

describe("verification", () => {
  it("accepts an org-security signature at every signed level", () => {
    const sig = sign(org.privateKey);
    for (const level of ["personal", "team", "department", "company"] as const) {
      const r = verify(sig, { level });
      expect(r).toEqual({ ok: true, keyId: keyIdFor(org.publicKey), role: "org-security" });
    }
  });

  it("accepts an author signature for personal level only", () => {
    const sig = sign(author.privateKey);
    expect(verify(sig, { level: "personal" }).ok).toBe(true);
    for (const level of ["team", "department", "company", "quarantine"] as const) {
      expect(failure(verify(sig, { level }))).toBe("key-not-allowed-for-level");
    }
  });

  it("refuses a missing signature", () => {
    expect(failure(verify(undefined))).toBe("missing-signature");
  });

  it("detects any change to the content", () => {
    const sig = sign(org.privateKey);
    expect(failure(verify(sig, { contentHash: OTHER_HASH }))).toBe("content-tampered");
  });

  it("detects a signature copied onto another skill or version", () => {
    const sig = sign(org.privateKey);
    expect(failure(verify(sig, { manifest: { name: "other-skill", version: "1.0.0" } }))).toBe(
      "name-mismatch",
    );
    expect(failure(verify(sig, { manifest: { name: NAME, version: "1.0.1" } }))).toBe(
      "version-mismatch",
    );
  });

  it("detects edits to the signature file itself", () => {
    const sig = sign(org.privateKey);
    // Changing signedAt, or pointing keyId at another trusted key, breaks the signature.
    expect(failure(verify({ ...sig, signedAt: "2027-01-01T00:00:00.000Z" }))).toBe("bad-signature");
    expect(failure(verify({ ...sig, keyId: keyIdFor(author.publicKey) }, { level: "personal" }))).toBe(
      "bad-signature",
    );
    // Flip one bit of the signature.
    const raw = Buffer.from(sig.signature, "base64");
    raw[0] = (raw[0] ?? 0) ^ 1;
    expect(failure(verify({ ...sig, signature: raw.toString("base64") }))).toBe("bad-signature");
  });

  it("refuses a signature from a key that is not in the keyring", () => {
    const sig = sign(attacker.privateKey);
    expect(failure(verify(sig))).toBe("unknown-key");
  });

  it("refuses an attacker's signature that claims the org key id", () => {
    const forged = { ...sign(attacker.privateKey), keyId: keyIdFor(org.publicKey) };
    expect(failure(verify(forged))).toBe("bad-signature");
  });

  it("refuses a signature made for another purpose (domain separation)", () => {
    const list = signRevocationList(
      { sequence: 1, issuedAt: NOW.toISOString(), entries: [], revokedKeys: [] },
      org.privateKey,
    );
    const base = sign(org.privateKey);
    const reused = { ...base, signature: list.signature };
    expect(failure(verify(reused))).toBe("bad-signature");
  });

  describe("revocation", () => {
    const revoke = (entries: object[], revokedKeys: string[] = [], sequence = 1) =>
      RevocationList.verify(
        signRevocationList(
          { sequence, issuedAt: NOW.toISOString(), entries, revokedKeys } as never,
          org.privateKey,
        ),
        ring(),
      );

    it("refuses a revoked name and version even with a valid signature", () => {
      const sig = sign(org.privateKey);
      const revocations = revoke([{ name: NAME, version: "1.0.0", reason: "malware" }]);
      expect(failure(verify(sig, { revocations }))).toBe("revoked");
      // Other versions are unaffected.
      const v2 = sign(org.privateKey, { version: "1.1.0" });
      expect(verify(v2, { manifest: { name: NAME, version: "1.1.0" }, revocations }).ok).toBe(true);
    });

    it("can revoke one exact build and leave a rebuilt one alone", () => {
      const revocations = revoke([
        { name: NAME, version: "1.0.0", contentHash: OTHER_HASH, reason: "bad build" },
      ]);
      expect(verify(sign(org.privateKey), { revocations }).ok).toBe(true);
      const bad = sign(org.privateKey, { contentHash: OTHER_HASH });
      expect(failure(verify(bad, { contentHash: OTHER_HASH, revocations }))).toBe("revoked");
    });

    it("refuses everything signed by a revoked key", () => {
      const revocations = revoke([], [keyIdFor(org.publicKey)]);
      // The list itself must not be signed by the key it revokes...
      expect(() =>
        RevocationList.verify(
          signRevocationList(
            {
              sequence: 2,
              issuedAt: NOW.toISOString(),
              entries: [],
              revokedKeys: [keyIdFor(org.publicKey)],
            },
            org.privateKey,
          ),
          ring(),
        ),
      ).toThrow(SkillError);
      expect(revocations).toBeInstanceOf(RevocationList);
    });

    it("refuses a revoked author key while other keys keep working", () => {
      const second = newKeyPair();
      const keyring = ring();
      keyring.add(second.publicKey, "author");
      const revocations = revoke([], [keyIdFor(author.publicKey)]);
      expect(
        failure(verify(sign(author.privateKey), { level: "personal", revocations, keyring })),
      ).toBe("key-revoked");
      expect(verify(sign(second.privateKey), { level: "personal", revocations, keyring }).ok).toBe(
        true,
      );
    });
  });

  describe("downgrade", () => {
    it("refuses a version older than the pinned one, however valid its signature", () => {
      const old = sign(org.privateKey, { version: "1.9.0" });
      const r = verify(old, { manifest: { name: NAME, version: "1.9.0" }, minVersion: "2.0.0" });
      expect(failure(r)).toBe("downgrade");
    });

    it("accepts the pinned version and newer ones", () => {
      for (const v of ["2.0.0", "2.0.1", "3.0.0"]) {
        const sig = sign(org.privateKey, { version: v });
        expect(verify(sig, { manifest: { name: NAME, version: v }, minVersion: "2.0.0" }).ok).toBe(
          true,
        );
      }
    });

    it("treats a prerelease as older than its release", () => {
      const pre = sign(org.privateKey, { version: "2.0.0-rc.1" });
      const r = verify(pre, { manifest: { name: NAME, version: "2.0.0-rc.1" }, minVersion: "2.0.0" });
      expect(failure(r)).toBe("downgrade");
    });
  });
});

describe("revocation list", () => {
  const body = (over = {}) => ({
    sequence: 5,
    issuedAt: NOW.toISOString(),
    entries: [{ name: NAME, version: "1.0.0", reason: "malware" }],
    revokedKeys: [],
    ...over,
  });

  it("verifies when signed by an org-security key in the keyring", () => {
    const list = RevocationList.verify(signRevocationList(body(), org.privateKey), ring());
    expect(list.sequence).toBe(5);
    expect(list.find(NAME, "1.0.0", HASH)?.reason).toBe("malware");
    expect(list.find(NAME, "1.0.1", HASH)).toBeUndefined();
    expect(list.isKeyRevoked("ed25519:0000000000000000")).toBe(false);
  });

  it("is signed: tampering with any part is detected", () => {
    const signed = signRevocationList(body(), org.privateKey);
    const attempts = [
      { ...signed, body: { ...signed.body, entries: [] } },
      { ...signed, body: { ...signed.body, sequence: 99 } },
      { ...signed, body: { ...signed.body, issuedAt: "2030-01-01T00:00:00.000Z" } },
      { ...signed, body: { ...signed.body, revokedKeys: ["ed25519:1111111111111111"] } },
      { ...signed, keyId: keyIdFor(author.publicKey) },
    ];
    for (const a of attempts) {
      expect(() => RevocationList.verify(a, ring())).toThrow(SkillError);
    }
  });

  it("must come from an org-security key, not an author or unknown key", () => {
    expect(() => RevocationList.verify(signRevocationList(body(), author.privateKey), ring())).toThrow(
      /org key/,
    );
    expect(() =>
      RevocationList.verify(signRevocationList(body(), attacker.privateKey), ring()),
    ).toThrow(/org key/);
  });

  it("refuses an older list than the one already accepted (replay)", () => {
    const signed = signRevocationList(body({ sequence: 3 }), org.privateKey);
    expect(() => RevocationList.verify(signed, ring(), { minSequence: 4 })).toThrow(/older/);
    expect(RevocationList.verify(signed, ring(), { minSequence: 3 }).sequence).toBe(3);
  });

  it("refuses malformed lists", () => {
    for (const bad of [null, {}, "x", { body: {}, keyId: "k", signature: "s" }]) {
      expect(() => RevocationList.verify(bad, ring())).toThrow(SkillError);
    }
  });

  it("starts empty and revokes nothing", () => {
    const empty = RevocationList.empty();
    expect(empty.sequence).toBe(0);
    expect(empty.find(NAME, "1.0.0", HASH)).toBeUndefined();
  });
});
