import { createHash, randomBytes } from "node:crypto";

/**
 * Canonical JSON (sorted keys, no whitespace). Every package that hashes structured data
 * (receipts, audit chain, content hashes) must use this one implementation.
 * Rejects undefined, functions, symbols, bigint, NaN and Infinity.
 */
export function canonicalJson(value: unknown): string {
  const seen = new Set<object>();
  const walk = (v: unknown): string => {
    if (v === null) return "null";
    switch (typeof v) {
      case "string":
        return JSON.stringify(v);
      case "boolean":
        return v ? "true" : "false";
      case "number":
        if (!Number.isFinite(v)) throw new TypeError("canonicalJson: non-finite number");
        return JSON.stringify(v);
      case "object": {
        if (seen.has(v)) throw new TypeError("canonicalJson: cyclic value");
        seen.add(v);
        let out: string;
        if (Array.isArray(v)) {
          out = `[${v.map((x) => (x === undefined ? walk(null) : walk(x))).join(",")}]`;
        } else {
          const rec = v as Record<string, unknown>;
          const keys = Object.keys(rec)
            .filter((k) => rec[k] !== undefined)
            .sort();
          out = `{${keys.map((k) => `${JSON.stringify(k)}:${walk(rec[k])}`).join(",")}}`;
        }
        seen.delete(v);
        return out;
      }
      default:
        throw new TypeError(`canonicalJson: unsupported type ${typeof v}`);
    }
  };
  return walk(value);
}

export const sha256Hex = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

/** The hash a receipt is bound to: the tool name plus the exact arguments. */
export const hashArgs = (tool: string, args: unknown): string =>
  sha256Hex(canonicalJson({ tool, args }));

const B32 = "0123456789abcdefghjkmnpqrstvwxyz";
const b32 = (bytes: Uint8Array, len: number): string => {
  let out = "";
  let bits = 0;
  let acc = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5 && out.length < len) {
      out += B32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
};

/** Sortable unique id: `<prefix>_<10 chars of time><16 chars of randomness>`. */
export function newId(prefix: string, now: Date = new Date()): string {
  if (!/^[a-z][a-z0-9-]{0,15}$/.test(prefix)) throw new TypeError(`bad id prefix: ${prefix}`);
  let t = now.getTime();
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = B32[t % 32] + time;
    t = Math.floor(t / 32);
  }
  return `${prefix}_${time}${b32(randomBytes(10), 16)}`;
}
