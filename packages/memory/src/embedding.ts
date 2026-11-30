import { fail } from "./errors";

/**
 * Turns text into a vector. The interface is async so a real provider (a local model server, or a
 * hosted one reached through the vault's egress) fits; the hashing embedder below is the
 * deterministic default for tests and for installs with no embedding model.
 */
export interface EmbeddingProvider {
  /** Stable name of the embedding space. Vectors from different ids are never compared. */
  readonly id: string;
  readonly dims: number;
  embed(texts: readonly string[]): Promise<Float32Array[]>;
}

const fnv1a = (s: string, seed = 0x811c9dc5): number => {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
};

export const tokenize = (text: string): string[] =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Feature hashing: words, adjacent word pairs and the letter triples of longer words are hashed
 * into `dims` buckets with a sign, then the vector is scaled to unit length. It has no model behind
 * it, so it finds text that shares words and word parts, not text that merely means the same. It
 * is deterministic: the same text always gives the same vector, on any machine.
 */
export class HashingEmbedder implements EmbeddingProvider {
  readonly id: string;

  constructor(readonly dims = 256) {
    if (!Number.isInteger(dims) || dims < 8 || dims > 4096)
      fail("invalid-input", "dims must be an integer from 8 to 4096");
    this.id = `hashing-v1-${dims}`;
  }

  async embed(texts: readonly string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.vector(t));
  }

  vector(text: string): Float32Array {
    const acc = new Float64Array(this.dims);
    const add = (feature: string, weight: number): void => {
      const idx = fnv1a(feature) % this.dims;
      acc[idx] = (acc[idx] ?? 0) + (fnv1a(feature, 0x9747b28c) & 1 ? weight : -weight);
    };
    const tokens = tokenize(text);
    tokens.forEach((t, i) => {
      add(`u:${t}`, 1);
      const prev = tokens[i - 1];
      if (prev !== undefined) add(`b:${prev} ${t}`, 0.7);
      for (let j = 0; t.length >= 4 && j + 3 <= t.length; j++) add(`t:${t.slice(j, j + 3)}`, 0.3);
    });
    let norm = 0;
    for (const x of acc) norm += x * x;
    norm = Math.sqrt(norm);
    const out = new Float32Array(this.dims);
    if (norm > 0) for (let i = 0; i < this.dims; i++) out[i] = (acc[i] ?? 0) / norm;
    return out;
  }
}

/** Cosine similarity in [-1, 1]; 0 when either vector is all zeros. */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length)
    fail("invalid-input", `vectors differ in length (${a.length} and ${b.length})`);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

export interface Scored {
  id: string;
  score: number;
}

/**
 * The fallback every embedding provider shares: compare the query with every candidate and keep the
 * best `k`. Linear in the number of candidates, which is fine for one company's memory; an indexed
 * store can replace it behind the same call. Ties break by id so results never depend on row order.
 */
export function bruteForceTopK(
  query: Float32Array,
  candidates: Iterable<{ id: string; vec: Float32Array }>,
  k: number,
): Scored[] {
  const scored: Scored[] = [];
  for (const c of candidates) {
    if (c.vec.length !== query.length) continue;
    scored.push({ id: c.id, score: cosine(query, c.vec) });
  }
  scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return scored.slice(0, Math.max(0, k));
}

/** Little-endian float32 bytes, for a BLOB column. */
export const encodeVector = (v: Float32Array): Uint8Array =>
  new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));

export function decodeVector(bytes: Uint8Array): Float32Array {
  if (bytes.byteLength % 4 !== 0)
    fail("invalid-input", "a stored vector is not a whole number of floats");
  // Copy: a BLOB handed back by SQLite is not guaranteed to be 4-byte aligned.
  return new Float32Array(new Uint8Array(bytes).buffer);
}
