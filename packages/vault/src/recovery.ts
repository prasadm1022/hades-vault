/**
 * Printed recovery key: 160 random bits as Crockford base32 (32 characters) plus a 20-bit
 * checksum (4 characters), shown as nine groups of four: `XXXX-XXXX-...`.
 *
 * The checksum only catches typos; it is computed from the key itself and says nothing about
 * any vault. Because the key is 160 bits of real randomness, it is stretched with HKDF, not
 * Argon2id: brute force is already out of reach.
 */
import { createHash } from "node:crypto";
import { randomBytes } from "./crypto";
import { VaultError } from "./errors";

export const RECOVERY_KEY_BYTES = 20;
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const DATA_CHARS = 32;
const CHECK_CHARS = 4;

function encode(bytes: Uint8Array): string {
  let out = "";
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

function decode(chars: string): Buffer {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const c of chars) {
    const v = ALPHABET.indexOf(c);
    if (v < 0) throw new VaultError("INVALID", "recovery key contains an invalid character");
    acc = ((acc << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((acc >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function checksum(data: Uint8Array): string {
  const h = createHash("sha256").update("hades-vault/recovery-key/v1").update(data).digest();
  return encode(h.subarray(0, 3)).slice(0, CHECK_CHARS);
}

export function formatRecoveryKey(data: Uint8Array): string {
  if (data.byteLength !== RECOVERY_KEY_BYTES) {
    throw new VaultError("INVALID", "recovery key must be 20 bytes");
  }
  const s = encode(data) + checksum(data);
  return s.match(/.{4}/g)!.join("-");
}

export function generateRecoveryKey(): { text: string; bytes: Buffer } {
  const bytes = randomBytes(RECOVERY_KEY_BYTES);
  return { text: formatRecoveryKey(bytes), bytes };
}

/** Accepts any case, spaces or dashes, and the usual Crockford look-alikes (O=0, I=L=1). */
export function parseRecoveryKey(text: string): Buffer {
  const norm = text.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (norm.length !== DATA_CHARS + CHECK_CHARS) {
    throw new VaultError("INVALID", "recovery key has the wrong length");
  }
  for (const c of norm) {
    if (!ALPHABET.includes(c)) {
      throw new VaultError("INVALID", "recovery key contains an invalid character");
    }
  }
  const data = decode(norm.slice(0, DATA_CHARS));
  if (data.byteLength !== RECOVERY_KEY_BYTES || checksum(data) !== norm.slice(DATA_CHARS)) {
    throw new VaultError("INVALID", "recovery key checksum does not match; check for typos");
  }
  return data;
}
