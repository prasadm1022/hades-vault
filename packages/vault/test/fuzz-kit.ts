/**
 * Shared settings for the fuzz and property suites (HV-109). `npm test` runs every property with a
 * fixed seed and a small number of runs, so it is fast and the same on every machine. A longer run:
 *
 *   HV_FUZZ_RUNS=5000 npx vitest run packages/vaultd/test/fuzz     # more cases per property
 *   HV_FUZZ_SEED=12345 HV_FUZZ_RUNS=5000 npx vitest run ...        # another seed
 *
 * A failing property prints its seed and the shrunk counterexample; run it again with the same
 * `HV_FUZZ_SEED` to reproduce it, then turn it into a plain regression test.
 */
import fc from "fast-check";

const envInt = (name: string): number | undefined => {
  const raw = process.env[name];
  if (raw === undefined || !/^\d{1,9}$/.test(raw)) return undefined;
  return Number(raw);
};

/**
 * How many cases to run. `cost` is how expensive one case is relative to a cheap parse, so a long
 * run spends about the same time on each suite: a case that makes an HTTP request counts 10, one
 * that scrubs a megabyte counts 100.
 */
export const fuzzRuns = (base: number, cost = 1): number => {
  const asked = envInt("HV_FUZZ_RUNS");
  return asked === undefined ? base : Math.max(base, Math.ceil(asked / cost));
};

/** A fixed seed per suite name (so suites do not all draw the same numbers), or `HV_FUZZ_SEED`. */
export const fuzzSeed = (suite: string): number => {
  const given = envInt("HV_FUZZ_SEED");
  if (given !== undefined) return given;
  let h = 2166136261;
  for (const ch of suite) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return h;
};

export const params = (suite: string, base: number, cost = 1): fc.Parameters<unknown> => ({
  seed: fuzzSeed(suite),
  numRuns: fuzzRuns(base, cost),
});

/** Awaits a promise but fails (instead of hanging the run) when it takes longer than `ms`. */
export function within<T>(ms: number, what: string, p: Promise<T>): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    t = setTimeout(() => reject(new Error(`hang: ${what} took more than ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

/** Values a hostile client might send in place of a string, a number or an object. */
export const evilValue: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 4, arbitrary: fc.jsonValue({ maxDepth: 4 }) },
  { weight: 2, arbitrary: fc.string({ unit: "binary", maxLength: 300 }) },
  { weight: 1, arbitrary: fc.constantFrom(null, true, false, 0, -1, 1e308, -0, 2 ** 53, "", " ") },
  { weight: 1, arbitrary: fc.integer({ min: 128, max: 70_000 }).map((n) => "A".repeat(n)) },
  {
    weight: 1,
    arbitrary: fc.constantFrom(
      { __proto__: null },
      JSON.parse('{"__proto__":{"polluted":true}}'),
      { constructor: { prototype: { polluted: true } } },
      [[[[[[[[[[]]]]]]]]]],
    ),
  },
);
