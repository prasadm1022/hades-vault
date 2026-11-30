import { z } from "zod";
import type { Usage } from "@hades/schemas";
import defaultPricing from "./pricing.json";

/** Prices are integers: USD micro-dollars per one million tokens. */
export const PriceEntry = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  inputPerMTok: z.int().nonnegative(),
  outputPerMTok: z.int().nonnegative(),
  cacheReadPerMTok: z.int().nonnegative(),
  cacheWritePerMTok: z.int().nonnegative(),
  source: z.string(),
  asOf: z.iso.date(),
  /** True until a human has checked the number against the provider's page. */
  verify: z.boolean(),
});
export type PriceEntry = z.infer<typeof PriceEntry>;

export const PricingData = z.object({
  currency: z.literal("USD"),
  unit: z.string(),
  notes: z.string().optional(),
  prices: z.array(PriceEntry),
});
export type PricingData = z.infer<typeof PricingData>;

export class UnknownModelPriceError extends Error {
  override readonly name = "UnknownModelPriceError";
  constructor(
    readonly provider: string,
    readonly model: string,
  ) {
    super(
      `no price for ${provider}/${model}; add it to the pricing table (prices are never guessed)`,
    );
  }
}

const MILLION = 1_000_000n;

/** ceil(a / b) for non-negative bigints. Rounding up keeps budget checks conservative. */
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

export class PricingTable {
  private readonly byKey = new Map<string, PriceEntry>();

  constructor(data: PricingData) {
    const parsed = PricingData.parse(data);
    for (const p of parsed.prices) {
      const k = `${p.provider}/${p.model}`;
      if (this.byKey.has(k)) throw new Error(`duplicate price entry ${k}`);
      this.byKey.set(k, p);
    }
  }

  /** The table shipped in pricing.json. */
  static default(): PricingTable {
    return new PricingTable(defaultPricing as PricingData);
  }

  /** A new table with extra or overriding entries (e.g. a self-hosted model at its real cost). */
  with(entries: PriceEntry[]): PricingTable {
    const merged = new Map(this.byKey);
    for (const e of entries.map((x) => PriceEntry.parse(x)))
      merged.set(`${e.provider}/${e.model}`, e);
    return new PricingTable({
      currency: "USD",
      unit: "micro-dollars per million tokens",
      prices: [...merged.values()],
    });
  }

  has(provider: string, model: string): boolean {
    return this.byKey.has(`${provider}/${model}`);
  }

  entry(provider: string, model: string): PriceEntry {
    const e = this.byKey.get(`${provider}/${model}`);
    if (!e) throw new UnknownModelPriceError(provider, model);
    return e;
  }

  entries(): PriceEntry[] {
    return [...this.byKey.values()];
  }

  /** Cost of one usage record in integer USD micro-dollars, rounded up. */
  price(provider: string, model: string, usage: Usage): number {
    const e = this.entry(provider, model);
    const total =
      BigInt(usage.inputTokens) * BigInt(e.inputPerMTok) +
      BigInt(usage.outputTokens) * BigInt(e.outputPerMTok) +
      BigInt(usage.cacheReadTokens) * BigInt(e.cacheReadPerMTok) +
      BigInt(usage.cacheWriteTokens) * BigInt(e.cacheWritePerMTok);
    const micros = ceilDiv(total, MILLION);
    if (micros > BigInt(Number.MAX_SAFE_INTEGER))
      throw new RangeError("cost exceeds safe integer range");
    return Number(micros);
  }
}

export const addUsage = (a: Usage, b: Usage): Usage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
});

export const ZERO_USAGE: Usage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};
