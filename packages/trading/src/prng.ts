// SPDX-License-Identifier: MIT
// Copyright (c) hades-vault contributors. Written from scratch for this repository.

import { sha256Hex } from "@hades/schemas";

/**
 * Seeded integer PRNG (xoshiro128**, 32-bit state words). Pure integer arithmetic, so the same
 * seed gives the same stream on every platform. The seed is hashed first, so small or similar
 * seeds still give unrelated streams. Used only for modelled randomness such as slippage jitter;
 * never for anything that touches cash directly.
 */
export class Rng {
  #s0: number;
  #s1: number;
  #s2: number;
  #s3: number;

  constructor(seed: number | string) {
    if (typeof seed === "number" && !Number.isSafeInteger(seed)) {
      throw new TypeError("Rng: numeric seed must be a safe integer");
    }
    const h = sha256Hex(`hades-trading-rng:${typeof seed}:${String(seed)}`);
    const w = (i: number) => parseInt(h.slice(i * 8, i * 8 + 8), 16) | 0;
    this.#s0 = w(0);
    this.#s1 = w(1);
    this.#s2 = w(2);
    this.#s3 = w(3);
    // xoshiro must not start from the all-zero state (sha256 makes this practically impossible).
    if ((this.#s0 | this.#s1 | this.#s2 | this.#s3) === 0) this.#s0 = 1;
  }

  /** Next unsigned 32-bit integer. */
  nextU32(): number {
    const rotl = (x: number, k: number) => (x << k) | (x >>> (32 - k));
    const result = Math.imul(rotl(Math.imul(this.#s1, 5), 7), 9) >>> 0;
    const t = this.#s1 << 9;
    this.#s2 ^= this.#s0;
    this.#s3 ^= this.#s1;
    this.#s1 ^= this.#s2;
    this.#s0 ^= this.#s3;
    this.#s2 ^= t;
    this.#s3 = rotl(this.#s3, 11);
    return result;
  }

  /** Uniform integer in [0, maxExclusive), unbiased (rejection sampling). */
  nextInt(maxExclusive: number): number {
    if (!Number.isInteger(maxExclusive) || maxExclusive <= 0 || maxExclusive > 0x1_0000_0000) {
      throw new RangeError("Rng.nextInt: maxExclusive must be an integer in 1..2^32");
    }
    const limit = 0x1_0000_0000 - (0x1_0000_0000 % maxExclusive);
    let x = this.nextU32();
    while (x >= limit) x = this.nextU32();
    return x % maxExclusive;
  }
}
