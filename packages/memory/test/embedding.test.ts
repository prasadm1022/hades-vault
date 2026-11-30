import { describe, expect, it } from "vitest";
import {
  HashingEmbedder,
  bruteForceTopK,
  cosine,
  decodeVector,
  encodeVector,
  tokenize,
} from "../src/embedding";

describe("HashingEmbedder", () => {
  it("is deterministic: the same text gives the same vector, in any instance", async () => {
    const a = new HashingEmbedder(64);
    const b = new HashingEmbedder(64);
    const [x] = await a.embed(["Deploy the staging server tonight"]);
    const [y] = await b.embed(["Deploy the staging server tonight"]);
    expect(Array.from(x as Float32Array)).toEqual(Array.from(y as Float32Array));
    // Pinned values: if the hashing or the features change, stored vectors stop matching and this fails.
    expect(
      Array.from(new HashingEmbedder(16).vector("hello world"), (v) => Math.round(v * 1000) / 1000),
    ).toMatchInlineSnapshot(`
      [
        0,
        0,
        0.682,
        -0.157,
        0,
        0,
        0,
        0,
        0.157,
        -0.157,
        0.157,
        0,
        0.157,
        0,
        0.525,
        -0.367,
      ]
    `);
  });

  it("returns unit-length vectors, and a zero vector for text with no words", () => {
    const e = new HashingEmbedder(128);
    const v = e.vector("quarterly budget review for the sales team");
    expect(Math.sqrt(Array.from(v).reduce((n, x) => n + x * x, 0))).toBeCloseTo(1, 5);
    expect(Array.from(e.vector("!!! ???")).every((x) => x === 0)).toBe(true);
    expect(cosine(e.vector(""), v)).toBe(0);
  });

  it("scores texts that share words and word parts above unrelated text", () => {
    const e = new HashingEmbedder(256);
    const q = e.vector("deploy the staging server");
    expect(cosine(q, e.vector("deploying staging servers"))).toBeGreaterThan(
      cosine(q, e.vector("quarterly budget review")) + 0.2,
    );
    expect(cosine(q, e.vector("deploy the staging server"))).toBeCloseTo(1, 5);
  });

  it("refuses silly dimensions and names itself by them", () => {
    expect(() => new HashingEmbedder(4)).toThrow(/dims/);
    expect(() => new HashingEmbedder(1.5)).toThrow();
    expect(new HashingEmbedder(64).id).toBe("hashing-v1-64");
  });

  it("tokenizes letters and digits in any script", () => {
    expect(tokenize("Rust 1.85, naïve café — 東京!")).toEqual([
      "rust",
      "1",
      "85",
      "naïve",
      "café",
      "東京",
    ]);
  });
});

describe("cosine and brute-force search", () => {
  const v = (...xs: number[]) => new Float32Array(xs);

  it("is 1 for the same direction, 0 for orthogonal, -1 for opposite", () => {
    expect(cosine(v(1, 2), v(2, 4))).toBeCloseTo(1, 6);
    expect(cosine(v(1, 0), v(0, 1))).toBe(0);
    expect(cosine(v(1, 0), v(-1, 0))).toBeCloseTo(-1, 6);
    expect(() => cosine(v(1), v(1, 2))).toThrow(/differ in length/);
  });

  it("keeps the best k, breaking ties by id, and skips vectors of another size", () => {
    const q = v(1, 0);
    const top = bruteForceTopK(
      q,
      [
        { id: "b", vec: v(1, 0) },
        { id: "a", vec: v(1, 0) },
        { id: "c", vec: v(0.5, 0.5) },
        { id: "odd", vec: v(1, 0, 0) },
        { id: "d", vec: v(0, 1) },
      ],
      3,
    );
    expect(top.map((s) => s.id)).toEqual(["a", "b", "c"]);
    expect(bruteForceTopK(q, [{ id: "a", vec: v(1, 0) }], 0)).toEqual([]);
  });

  it("round-trips vectors through bytes, including an unaligned view", () => {
    const x = new Float32Array([0.25, -1.5, 3]);
    expect(Array.from(decodeVector(encodeVector(x)))).toEqual([0.25, -1.5, 3]);
    const padded = new Uint8Array(encodeVector(x).length + 1);
    padded.set(encodeVector(x), 1);
    expect(Array.from(decodeVector(padded.subarray(1)))).toEqual([0.25, -1.5, 3]);
    expect(() => decodeVector(new Uint8Array(5))).toThrow(/whole number of floats/);
  });
});
