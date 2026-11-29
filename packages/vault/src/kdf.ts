/**
 * Argon2id passphrase stretching (hash-wasm). Production parameters have a hard floor that no
 * public option can lower. Fast parameters exist only as the clearly named
 * `unsafeTestKdfParams` token, which a caller must pass explicitly, by identity, to be allowed.
 */
import { argon2id } from "hash-wasm";
import { z } from "zod";
import { VaultError } from "./errors";

export interface Argon2idParams {
  /** Memory in KiB. */
  memoryKiB: number;
  iterations: number;
  parallelism: number;
}

/** OWASP-style defaults: 64 MiB, 3 passes, 1 lane. */
export const DEFAULT_KDF_PARAMS: Readonly<Argon2idParams> = Object.freeze({
  memoryKiB: 64 * 1024,
  iterations: 3,
  parallelism: 1,
});

/** Nothing below this is accepted on the production path, from options or from a keystore file. */
export const KDF_FLOOR: Readonly<Argon2idParams> = DEFAULT_KDF_PARAMS;

/** Ceiling so a tampered keystore cannot make unlock allocate gigabytes or spin for hours. */
export const KDF_CEILING: Readonly<Argon2idParams> = Object.freeze({
  memoryKiB: 4 * 1024 * 1024,
  iterations: 64,
  parallelism: 16,
});

const UNSAFE = Symbol("hades-vault.unsafe-test-kdf");

/**
 * TEST ONLY. Tiny Argon2id parameters so test suites do not spend seconds per unlock.
 * A vault created with these is trivially brute-forced. `Vault.create` and `Vault.open` only
 * accept sub-floor parameters when this exact object is passed as `unsafeTestKdf`.
 */
export const unsafeTestKdfParams: Readonly<Argon2idParams & { readonly [UNSAFE]: true }> =
  Object.freeze({ memoryKiB: 64, iterations: 1, parallelism: 1, [UNSAFE]: true as const });

export type UnsafeTestKdfToken = typeof unsafeTestKdfParams;

export const Argon2idParamsSchema = z.object({
  memoryKiB: z.int().positive(),
  iterations: z.int().positive(),
  parallelism: z.int().positive(),
});

const belowFloor = (p: Argon2idParams): boolean =>
  p.memoryKiB < KDF_FLOOR.memoryKiB ||
  p.iterations < KDF_FLOOR.iterations ||
  p.parallelism < KDF_FLOOR.parallelism;

/**
 * Throws unless `p` is within [floor, ceiling], or the caller passed the unsafe test token and
 * `p` equals the test parameters exactly.
 */
export function assertKdfParams(p: Argon2idParams, unsafeToken?: unknown): void {
  const parsed = Argon2idParamsSchema.safeParse(p);
  if (!parsed.success) throw new VaultError("INVALID", "KDF parameters are malformed");
  if (
    p.memoryKiB > KDF_CEILING.memoryKiB ||
    p.iterations > KDF_CEILING.iterations ||
    p.parallelism > KDF_CEILING.parallelism
  ) {
    throw new VaultError("INVALID", "KDF parameters exceed the allowed ceiling");
  }
  if (p.memoryKiB < 8 * p.parallelism) {
    throw new VaultError("INVALID", "Argon2 memory must be at least 8 KiB per lane");
  }
  if (!belowFloor(p)) return;
  const isToken =
    unsafeToken === unsafeTestKdfParams &&
    p.memoryKiB === unsafeTestKdfParams.memoryKiB &&
    p.iterations === unsafeTestKdfParams.iterations &&
    p.parallelism === unsafeTestKdfParams.parallelism;
  if (!isToken) {
    throw new VaultError(
      "KDF_BELOW_FLOOR",
      `Argon2id parameters are below the floor (m=${KDF_FLOOR.memoryKiB} KiB, t=${KDF_FLOOR.iterations}, p=${KDF_FLOOR.parallelism})`,
    );
  }
}

/** Raw Argon2id. Callers on the vault path go through `deriveFromPassphrase`. */
export async function argon2idRaw(
  password: Uint8Array | string,
  salt: Uint8Array,
  p: Argon2idParams,
  hashLength = 32,
): Promise<Buffer> {
  const out = await argon2id({
    password,
    salt,
    iterations: p.iterations,
    memorySize: p.memoryKiB,
    parallelism: p.parallelism,
    hashLength,
    outputType: "binary",
  });
  return Buffer.from(out);
}

/** Argon2id with the floor enforced. */
export async function deriveFromPassphrase(
  passphrase: string,
  salt: Uint8Array,
  p: Argon2idParams,
  unsafeToken?: unknown,
): Promise<Buffer> {
  assertKdfParams(p, unsafeToken);
  if (salt.byteLength < 16) throw new VaultError("INVALID", "salt must be at least 16 bytes");
  // NFKC so the same passphrase typed on different keyboards/OSes derives the same key.
  return argon2idRaw(passphrase.normalize("NFKC"), salt, p);
}
