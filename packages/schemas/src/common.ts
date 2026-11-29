import { z } from "zod";

/** Opaque identifier, e.g. `run_01J...`. */
export const Id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
export type Id = z.infer<typeof Id>;

export const IsoTimestamp = z.iso.datetime({ offset: true });
export type IsoTimestamp = z.infer<typeof IsoTimestamp>;

export const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
export type Sha256Hex = z.infer<typeof Sha256Hex>;

export const SemVer = z
  .string()
  .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/, "expected semver x.y.z");
export type SemVer = z.infer<typeof SemVer>;

export const Json: z.ZodType<unknown> = z.unknown();

/**
 * Money is an arbitrary-precision integer in minor units, carried as a decimal string
 * (JSON has no bigint, and 1 ETH is 1e18 wei). Never use floats for money.
 * Arithmetic lives in @hades/finance.
 */
export const CurrencyCode = z.string().regex(/^[A-Z0-9]{2,10}$/);
export const Money = z.object({
  amountMinor: z.string().regex(/^-?\d+$/),
  currency: CurrencyCode,
  /** Number of decimal places of one major unit (USD 2, JPY 0, ETH 18). */
  scale: z.int().min(0).max(36),
});
export type Money = z.infer<typeof Money>;

/**
 * What an action does to the world. Classes in RESERVED_CLASSES always need a human-approved
 * card and a receipt; they are never auto-approved and a tainted run loses them.
 */
export const ActionClass = z.enum([
  "read",
  "write-local",
  "write-external",
  "money",
  "trading",
  "credential",
  "cloud-resource",
  "publish",
  "irreversible",
]);
export type ActionClass = z.infer<typeof ActionClass>;

export const RESERVED_CLASSES: readonly ActionClass[] = [
  "money",
  "trading",
  "credential",
  "cloud-resource",
  "publish",
  "irreversible",
];

export const isReserved = (c: ActionClass): boolean => RESERVED_CLASSES.includes(c);

/** Where the content a run has seen came from. A run that saw untrusted content is tainted. */
export const Taint = z.object({
  tainted: z.boolean(),
  /** Free-form origin labels, e.g. "web:example.com", "file:README.md", "coding-agent". */
  sources: z.array(z.string()).default([]),
});
export type Taint = z.infer<typeof Taint>;

export const CLEAN_TAINT: Taint = { tainted: false, sources: [] };

export const mergeTaint = (a: Taint, b: Taint): Taint => ({
  tainted: a.tainted || b.tainted,
  sources: [...new Set([...a.sources, ...b.sources])],
});
