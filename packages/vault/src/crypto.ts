/**
 * Crypto primitives. Everything here is node:crypto; Argon2id lives in kdf.ts (hash-wasm).
 *
 * AEAD envelope: `nonce(12) || ciphertext || tag(16)`, AES-256-GCM. Associated data is
 * mandatory: every caller says what the ciphertext is bound to, so a ciphertext moved to a
 * different place fails to decrypt.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  randomBytes as nodeRandomBytes,
  sign as nodeSign,
  timingSafeEqual,
  verify as nodeVerify,
  type KeyObject,
} from "node:crypto";
import { VaultError } from "./errors";

export const KEY_BYTES = 32;
export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;

/**
 * With random 96-bit nonces, NIST SP 800-38D caps one key at 2^32 encryptions to keep the
 * collision probability negligible. We track the count per key object and refuse past it.
 */
export const MAX_ENCRYPTIONS_PER_KEY = 2 ** 32;

export const randomBytes = (n: number): Buffer => nodeRandomBytes(n);

const toBuf = (b: Uint8Array): Buffer => Buffer.from(b.buffer, b.byteOffset, b.byteLength);
const aadBuf = (aad: string | Uint8Array): Buffer =>
  typeof aad === "string" ? Buffer.from(aad, "utf8") : toBuf(aad);

/** Best-effort zeroisation. JS cannot guarantee no copies exist (GC, node internals). */
export function zeroize(...bufs: (Uint8Array | undefined)[]): void {
  for (const b of bufs) b?.fill(0);
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

/**
 * An AES-256-GCM key with a usage counter (the "counter guard"): nonces are random, and the
 * counter makes sure one key never encrypts more than MAX_ENCRYPTIONS_PER_KEY messages.
 */
export class AeadKey {
  readonly #get: () => Uint8Array;
  readonly #owned: Buffer | undefined;
  #count = 0;
  readonly #limit: number;
  /**
   * `key` is either raw key bytes (copied; wiped by `zeroize()`), or a provider called on every
   * use. A provider lets a `KeyRing` own the only copy of the key, so locking the ring makes
   * this object fail closed instead of holding a stale copy.
   */
  constructor(key: Uint8Array | (() => Uint8Array), opts: { limit?: number } = {}) {
    if (typeof key === "function") {
      this.#get = key;
    } else {
      if (key.byteLength !== KEY_BYTES) {
        throw new VaultError("INVALID", "AEAD key must be 32 bytes");
      }
      this.#owned = Buffer.from(key);
      this.#get = () => this.#owned!;
    }
    this.#limit = opts.limit ?? MAX_ENCRYPTIONS_PER_KEY;
  }
  get encryptions(): number {
    return this.#count;
  }
  encrypt(plaintext: Uint8Array, aad: string | Uint8Array): Buffer {
    const key = this.#get();
    if (this.#count >= this.#limit) {
      throw new VaultError("LIMIT", "encryption budget for this key is exhausted; rotate the key");
    }
    this.#count++;
    return aeadEncryptWithNonce(key, randomBytes(NONCE_BYTES), plaintext, aad);
  }
  decrypt(envelope: Uint8Array, aad: string | Uint8Array): Buffer {
    return aeadDecrypt(this.#get(), envelope, aad);
  }
  zeroize(): void {
    this.#owned?.fill(0);
  }
}

/** One-shot encryption with a fresh random nonce. */
export function aeadEncrypt(key: Uint8Array, plaintext: Uint8Array, aad: string | Uint8Array) {
  return aeadEncryptWithNonce(key, randomBytes(NONCE_BYTES), plaintext, aad);
}

/**
 * Encryption with a caller-chosen nonce. Internal and for known-answer tests only: never
 * exported from the package index, because a reused nonce breaks GCM completely.
 */
export function aeadEncryptWithNonce(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad: string | Uint8Array,
): Buffer {
  if (key.byteLength !== KEY_BYTES) throw new VaultError("INVALID", "AEAD key must be 32 bytes");
  if (nonce.byteLength !== NONCE_BYTES) throw new VaultError("INVALID", "nonce must be 12 bytes");
  const c = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  c.setAAD(aadBuf(aad));
  const body = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([toBuf(nonce), body, c.getAuthTag()]);
}

export function aeadDecrypt(
  key: Uint8Array,
  envelope: Uint8Array,
  aad: string | Uint8Array,
): Buffer {
  if (key.byteLength !== KEY_BYTES) throw new VaultError("INVALID", "AEAD key must be 32 bytes");
  if (envelope.byteLength < NONCE_BYTES + TAG_BYTES) {
    throw new VaultError("INTEGRITY", "ciphertext is too short");
  }
  const env = toBuf(envelope);
  const nonce = env.subarray(0, NONCE_BYTES);
  const tag = env.subarray(env.byteLength - TAG_BYTES);
  const body = env.subarray(NONCE_BYTES, env.byteLength - TAG_BYTES);
  try {
    const d = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
    d.setAAD(aadBuf(aad));
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]);
  } catch {
    throw new VaultError("INTEGRITY", "authenticated decryption failed");
  }
}

/** HKDF-SHA256 (RFC 5869). */
export function hkdf(
  ikm: Uint8Array,
  salt: Uint8Array | string,
  info: Uint8Array | string,
  length = KEY_BYTES,
): Buffer {
  return Buffer.from(hkdfSync("sha256", ikm, salt, info, length));
}

/** HMAC-SHA256 (RFC 2104 / 4231). */
export function hmacSha256(key: Uint8Array, data: Uint8Array | string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

// PKCS#8 DER prefix for a raw 32-byte Ed25519 seed (RFC 8410).
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX_LEN = 12;

export interface Ed25519KeyPair {
  privateKey: KeyObject;
  /** Raw 32-byte public key. */
  publicKey: Buffer;
}

/** Ed25519 key pair from a 32-byte seed (RFC 8032 secret key). */
export function ed25519FromSeed(seed: Uint8Array): Ed25519KeyPair {
  if (seed.byteLength !== 32) throw new VaultError("INVALID", "Ed25519 seed must be 32 bytes");
  const der = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  der.fill(0);
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return { privateKey, publicKey: Buffer.from(spki.subarray(ED25519_SPKI_PREFIX_LEN)) };
}

export function ed25519Sign(privateKey: KeyObject, message: Uint8Array | string): Buffer {
  return nodeSign(null, typeof message === "string" ? Buffer.from(message) : message, privateKey);
}

export function ed25519Verify(
  publicKey: Uint8Array,
  message: Uint8Array | string,
  signature: Uint8Array,
): boolean {
  if (publicKey.byteLength !== 32 || signature.byteLength !== 64) return false;
  try {
    const key = createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), publicKey]),
      format: "der",
      type: "spki",
    });
    return nodeVerify(
      null,
      typeof message === "string" ? Buffer.from(message) : message,
      key,
      signature,
    );
  } catch {
    return false;
  }
}
