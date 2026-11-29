import { describe, expect, it } from "vitest";
import {
  AeadKey,
  NONCE_BYTES,
  aeadDecrypt,
  aeadEncrypt,
  aeadEncryptWithNonce,
  constantTimeEqual,
  ed25519FromSeed,
  ed25519Sign,
  ed25519Verify,
  hkdf,
  hmacSha256,
} from "../src/crypto";
import {
  DEFAULT_KDF_PARAMS,
  KDF_FLOOR,
  argon2idRaw,
  assertKdfParams,
  deriveFromPassphrase,
  unsafeTestKdfParams,
} from "../src/kdf";
import { isVaultError } from "../src/errors";

const hex = (s: string) => Buffer.from(s, "hex");

describe("HKDF-SHA256 (RFC 5869)", () => {
  it("test case 1", () => {
    const okm = hkdf(
      Buffer.alloc(22, 0x0b),
      hex("000102030405060708090a0b0c"),
      hex("f0f1f2f3f4f5f6f7f8f9"),
      42,
    );
    expect(okm.toString("hex")).toBe(
      "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
    );
  });
  it("test case 3 (empty salt and info)", () => {
    const okm = hkdf(Buffer.alloc(22, 0x0b), Buffer.alloc(0), Buffer.alloc(0), 42);
    expect(okm.toString("hex")).toBe(
      "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8",
    );
  });
});

describe("HMAC-SHA256 (RFC 4231)", () => {
  it("test case 1", () => {
    expect(hmacSha256(Buffer.alloc(20, 0x0b), "Hi There").toString("hex")).toBe(
      "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
    );
  });
  it("test case 2", () => {
    expect(hmacSha256(Buffer.from("Jefe"), "what do ya want for nothing?").toString("hex")).toBe(
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );
  });
});

describe("AES-256-GCM (NIST GCM spec vectors)", () => {
  it("test case 14: zero key, one zero block", () => {
    const env = aeadEncryptWithNonce(Buffer.alloc(32), Buffer.alloc(12), Buffer.alloc(16), "");
    expect(env.subarray(12, 28).toString("hex")).toBe("cea7403d4d606b6e074ec5d3baf39d18");
    expect(env.subarray(28).toString("hex")).toBe("d0d1c8a799996bf0265b98b5d48ab919");
  });
  it("test case 16: with associated data", () => {
    const key = hex("feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308");
    const iv = hex("cafebabefacedbaddecaf888");
    const pt = hex(
      "d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39",
    );
    const aad = hex("feedfacedeadbeeffeedfacedeadbeefabaddad2");
    const env = aeadEncryptWithNonce(key, iv, pt, aad);
    expect(env.subarray(12, 12 + pt.length).toString("hex")).toBe(
      "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662",
    );
    expect(env.subarray(12 + pt.length).toString("hex")).toBe("76fc6ece0f4e1768cddf8853bb2d551b");
    expect(aeadDecrypt(key, env, aad).equals(pt)).toBe(true);
  });
});

describe("AEAD tamper resistance", () => {
  const key = Buffer.alloc(32, 7);
  const env = aeadEncrypt(key, Buffer.from("attack at dawn"), "ctx:1");
  const expectIntegrity = (f: () => unknown) => {
    try {
      f();
      expect.unreachable();
    } catch (e) {
      expect(isVaultError(e, "INTEGRITY")).toBe(true);
    }
  };
  it("round-trips", () => {
    expect(aeadDecrypt(key, env, "ctx:1").toString()).toBe("attack at dawn");
  });
  it("rejects every single-bit flip in nonce, ciphertext and tag", () => {
    for (let i = 0; i < env.length; i++) {
      for (const bit of [0x01, 0x80]) {
        const t = Buffer.from(env);
        t[i]! ^= bit;
        expectIntegrity(() => aeadDecrypt(key, t, "ctx:1"));
      }
    }
  });
  it("rejects changed associated data, wrong key, truncation", () => {
    expectIntegrity(() => aeadDecrypt(key, env, "ctx:2"));
    expectIntegrity(() => aeadDecrypt(Buffer.alloc(32, 8), env, "ctx:1"));
    expectIntegrity(() => aeadDecrypt(key, env.subarray(0, env.length - 1), "ctx:1"));
    expectIntegrity(() => aeadDecrypt(key, env.subarray(0, 20), "ctx:1"));
  });
});

describe("nonce discipline", () => {
  it("never repeats a nonce across many encryptions under one key", () => {
    const k = new AeadKey(Buffer.alloc(32, 1));
    const seen = new Set<string>();
    for (let i = 0; i < 20_000; i++) {
      const n = k.encrypt(Buffer.from("x"), "a").subarray(0, NONCE_BYTES).toString("hex");
      expect(seen.has(n)).toBe(false);
      seen.add(n);
    }
    expect(k.encryptions).toBe(20_000);
  });
  it("counter guard refuses past the per-key budget", () => {
    const k = new AeadKey(Buffer.alloc(32, 1), { limit: 3 });
    for (let i = 0; i < 3; i++) k.encrypt(Buffer.from("x"), "a");
    expect(() => k.encrypt(Buffer.from("x"), "a")).toThrow(/budget/);
  });
});

describe("Ed25519 (RFC 8032 test 1)", () => {
  it("derives the public key and signature", () => {
    const kp = ed25519FromSeed(
      hex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"),
    );
    expect(kp.publicKey.toString("hex")).toBe(
      "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
    );
    const sig = ed25519Sign(kp.privateKey, Buffer.alloc(0));
    expect(sig.toString("hex")).toBe(
      "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
    );
    expect(ed25519Verify(kp.publicKey, Buffer.alloc(0), sig)).toBe(true);
    const bad = Buffer.from(sig);
    bad[0]! ^= 1;
    expect(ed25519Verify(kp.publicKey, Buffer.alloc(0), bad)).toBe(false);
    expect(ed25519Verify(kp.publicKey, "x", sig)).toBe(false);
  });
});

describe("constant-time compare", () => {
  it("compares", () => {
    expect(constantTimeEqual(Buffer.from("ab"), Buffer.from("ab"))).toBe(true);
    expect(constantTimeEqual(Buffer.from("ab"), Buffer.from("ac"))).toBe(false);
    expect(constantTimeEqual(Buffer.from("ab"), Buffer.from("abc"))).toBe(false);
  });
});

describe("Argon2id", () => {
  it("matches the reference implementation vector (t=2, m=64 MiB, p=1)", async () => {
    const out = await argon2idRaw("password", Buffer.from("somesalt"), {
      iterations: 2,
      memoryKiB: 1 << 16,
      parallelism: 1,
    });
    expect(out.toString("hex")).toBe(
      "09316115d5cf24ed5a15a31a3ba326e5cf32edc24702987c02b6566f61913cf7",
    );
  });
  it("has a floor that cannot be configured below", async () => {
    expect(DEFAULT_KDF_PARAMS).toEqual(KDF_FLOOR);
    expect(() => assertKdfParams(DEFAULT_KDF_PARAMS)).not.toThrow();
    for (const p of [
      { ...KDF_FLOOR, memoryKiB: KDF_FLOOR.memoryKiB - 1 },
      { ...KDF_FLOOR, iterations: 2 },
      { ...KDF_FLOOR, parallelism: 0 },
      { memoryKiB: 64, iterations: 1, parallelism: 1 },
    ]) {
      expect(() => assertKdfParams(p)).toThrow();
    }
    // A plain copy of the test params is not the token.
    expect(() => assertKdfParams({ ...unsafeTestKdfParams }, { ...unsafeTestKdfParams })).toThrow(
      /below the floor/,
    );
    // The token only unlocks the exact test params, not any other sub-floor value.
    expect(() =>
      assertKdfParams({ memoryKiB: 128, iterations: 1, parallelism: 1 }, unsafeTestKdfParams),
    ).toThrow(/below the floor/);
    expect(() => assertKdfParams(unsafeTestKdfParams, unsafeTestKdfParams)).not.toThrow();
    await expect(
      deriveFromPassphrase("pw", Buffer.alloc(16), { ...unsafeTestKdfParams }),
    ).rejects.toThrow(/below the floor/);
  });
  it("rejects parameters above the ceiling and malformed ones", () => {
    expect(() => assertKdfParams({ memoryKiB: 2 ** 30, iterations: 3, parallelism: 1 })).toThrow(
      /ceiling/,
    );
    expect(() => assertKdfParams({ memoryKiB: 1.5, iterations: 3, parallelism: 1 })).toThrow(
      /malformed/,
    );
  });
});
