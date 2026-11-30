/**
 * keystore.json: the master key, wrapped independently by every unlock method (passphrase,
 * recovery key; OS keychains later). Domain keys are derived from the master with HKDF and are
 * never stored. Changing the passphrase re-wraps the master only, so no data is re-encrypted.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, Domain } from "@hades/schemas";
import { z } from "zod";
import {
  AeadKey,
  KEY_BYTES,
  aeadDecrypt,
  aeadEncrypt,
  constantTimeEqual,
  hkdf,
  randomBytes,
  zeroize,
} from "./crypto";
import { VaultError, isVaultError } from "./errors";
import { atomicWriteFile } from "./fsutil";
import {
  Argon2idParamsSchema,
  DEFAULT_KDF_PARAMS,
  assertKdfParams,
  deriveFromPassphrase,
  type Argon2idParams,
} from "./kdf";
import { parseRecoveryKey } from "./recovery";

export const KEYSTORE_FILE = "keystore.json";
export const KEYSTORE_FORMAT = "hades-vault-keystore";
export const KEYSTORE_VERSION = 1;
export const MIN_PASSPHRASE_LENGTH = 8;

const B64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/);

export const PassphraseRecord = z.object({
  kind: z.literal("passphrase"),
  kdf: Argon2idParamsSchema.extend({ alg: z.literal("argon2id"), salt: B64 }),
  wrapped: B64,
});
export const RecoveryRecord = z.object({
  kind: z.literal("recovery-key"),
  kdf: z.object({ alg: z.literal("hkdf-sha256"), salt: B64 }),
  wrapped: B64,
});
export const WrappedKeyRecord = z.discriminatedUnion("kind", [PassphraseRecord, RecoveryRecord]);
export type WrappedKeyRecord = z.infer<typeof WrappedKeyRecord>;

export const KeystoreFile = z.object({
  format: z.literal(KEYSTORE_FORMAT),
  version: z.literal(KEYSTORE_VERSION),
  vaultId: z.string().regex(/^[a-f0-9]{32}$/),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  wrappers: z.array(WrappedKeyRecord).min(1),
});
export type KeystoreFile = z.infer<typeof KeystoreFile>;

export interface WrapContext {
  vaultId: string;
}

/**
 * One way of protecting the master key. Implementations: passphrase (Argon2id) and recovery
 * key (HKDF). An OS keychain backend (HV-113) implements the same interface.
 * `unwrap` must fail with `UNLOCK_FAILED` and nothing more specific.
 */
export interface KeyWrapper {
  readonly kind: WrappedKeyRecord["kind"];
  wrap(master: Uint8Array, ctx: WrapContext): Promise<WrappedKeyRecord>;
  unwrap(record: WrappedKeyRecord, ctx: WrapContext): Promise<Buffer>;
}

const unlockFailed = () => new VaultError("UNLOCK_FAILED", "could not unlock the vault");

// The associated data binds the wrapped key to this vault, this method and these KDF settings.
const wrapAad = (ctx: WrapContext, kind: string, kdf: unknown) =>
  canonicalJson({ v: KEYSTORE_VERSION, vaultId: ctx.vaultId, kind, kdf });

function unwrapWith(kek: Buffer, record: WrappedKeyRecord, ctx: WrapContext): Buffer {
  try {
    const master = aeadDecrypt(
      kek,
      Buffer.from(record.wrapped, "base64"),
      wrapAad(ctx, record.kind, record.kdf),
    );
    if (master.byteLength !== KEY_BYTES) throw unlockFailed();
    return master;
  } catch {
    throw unlockFailed();
  } finally {
    zeroize(kek);
  }
}

export class PassphraseWrapper implements KeyWrapper {
  readonly kind = "passphrase" as const;
  readonly #passphrase: string;
  readonly #params: Argon2idParams;
  readonly #unsafe: unknown;
  constructor(passphrase: string, opts: { params?: Argon2idParams; unsafeTestKdf?: unknown } = {}) {
    this.#passphrase = passphrase;
    this.#params = opts.params ?? DEFAULT_KDF_PARAMS;
    this.#unsafe = opts.unsafeTestKdf;
  }
  async wrap(master: Uint8Array, ctx: WrapContext): Promise<WrappedKeyRecord> {
    if (this.#passphrase.length < MIN_PASSPHRASE_LENGTH) {
      throw new VaultError(
        "INVALID",
        `passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters`,
      );
    }
    const salt = randomBytes(16);
    const p = this.#params;
    const kdf = {
      alg: "argon2id" as const,
      memoryKiB: p.memoryKiB,
      iterations: p.iterations,
      parallelism: p.parallelism,
      salt: salt.toString("base64"),
    };
    const kek = await deriveFromPassphrase(this.#passphrase, salt, p, this.#unsafe);
    try {
      const wrapped = aeadEncrypt(kek, master, wrapAad(ctx, this.kind, kdf));
      return { kind: this.kind, kdf, wrapped: wrapped.toString("base64") };
    } finally {
      zeroize(kek);
    }
  }
  async unwrap(record: WrappedKeyRecord, ctx: WrapContext): Promise<Buffer> {
    if (record.kind !== "passphrase") throw unlockFailed();
    const { alg: _alg, salt, ...params } = record.kdf;
    // Sub-floor parameters in the file are refused before any work is done (KDF_BELOW_FLOOR).
    assertKdfParams(params, this.#unsafe);
    let kek: Buffer;
    try {
      kek = await deriveFromPassphrase(
        this.#passphrase,
        Buffer.from(salt, "base64"),
        params,
        this.#unsafe,
      );
    } catch (e) {
      if (isVaultError(e, "KDF_BELOW_FLOOR")) throw e;
      throw unlockFailed();
    }
    return unwrapWith(kek, record, ctx);
  }
}

export class RecoveryKeyWrapper implements KeyWrapper {
  readonly kind = "recovery-key" as const;
  readonly #key: Buffer;
  /** Accepts the printed text or the raw 20 bytes. */
  constructor(recoveryKey: string | Uint8Array) {
    this.#key =
      typeof recoveryKey === "string" ? parseRecoveryKey(recoveryKey) : Buffer.from(recoveryKey);
  }
  #kek(salt: Buffer): Buffer {
    return hkdf(this.#key, salt, "hades-vault/v1/recovery-key-kek");
  }
  async wrap(master: Uint8Array, ctx: WrapContext): Promise<WrappedKeyRecord> {
    const salt = randomBytes(16);
    const kdf = { alg: "hkdf-sha256" as const, salt: salt.toString("base64") };
    const kek = this.#kek(salt);
    try {
      const wrapped = aeadEncrypt(kek, master, wrapAad(ctx, this.kind, kdf));
      return { kind: this.kind, kdf, wrapped: wrapped.toString("base64") };
    } finally {
      zeroize(kek);
    }
  }
  async unwrap(record: WrappedKeyRecord, ctx: WrapContext): Promise<Buffer> {
    if (record.kind !== "recovery-key") throw unlockFailed();
    return unwrapWith(this.#kek(Buffer.from(record.kdf.salt, "base64")), record, ctx);
  }
  zeroize(): void {
    zeroize(this.#key);
  }
}

export function keystorePath(dir: string): string {
  return join(dir, KEYSTORE_FILE);
}

export function keystoreExists(dir: string): boolean {
  return existsSync(keystorePath(dir));
}

export function readKeystore(dir: string): KeystoreFile {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(keystorePath(dir), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new VaultError("NOT_FOUND", "no keystore in this directory");
    }
    throw new VaultError("INVALID", "keystore.json is not valid JSON");
  }
  const parsed = KeystoreFile.safeParse(raw);
  if (!parsed.success) throw new VaultError("INVALID", "keystore.json failed validation");
  return parsed.data;
}

export function writeKeystore(dir: string, ks: KeystoreFile): void {
  KeystoreFile.parse(ks);
  atomicWriteFile(keystorePath(dir), `${JSON.stringify(ks, null, 2)}\n`, { mode: 0o600 });
}

/** Tries the wrapper against the record of its kind. Fails with the generic UNLOCK_FAILED. */
export async function unwrapMaster(ks: KeystoreFile, wrapper: KeyWrapper): Promise<Buffer> {
  const record = ks.wrappers.find((w) => w.kind === wrapper.kind);
  if (!record) throw unlockFailed();
  return wrapper.unwrap(record, { vaultId: ks.vaultId });
}

/** Replaces (or adds) the record for the wrapper's kind. The master key is unchanged. */
export async function rewrap(
  ks: KeystoreFile,
  master: Uint8Array,
  wrapper: KeyWrapper,
  now: Date,
): Promise<KeystoreFile> {
  const record = await wrapper.wrap(master, { vaultId: ks.vaultId });
  return {
    ...ks,
    updatedAt: now.toISOString(),
    wrappers: [...ks.wrappers.filter((w) => w.kind !== wrapper.kind), record],
  };
}

export async function newKeystore(
  wrappers: KeyWrapper[],
  now: Date,
): Promise<{ ks: KeystoreFile; master: Buffer }> {
  const master = randomBytes(KEY_BYTES);
  const vaultId = randomBytes(16).toString("hex");
  const records: WrappedKeyRecord[] = [];
  for (const w of wrappers) records.push(await w.wrap(master, { vaultId }));
  const ts = now.toISOString();
  return {
    ks: {
      format: KEYSTORE_FORMAT,
      version: KEYSTORE_VERSION,
      vaultId,
      createdAt: ts,
      updatedAt: ts,
      wrappers: records,
    },
    master,
  };
}

/** A purpose-specific key under a domain key (for example the audit checkpoint signing seed). */
export function deriveSubKey(domainKey: Uint8Array, domain: Domain, purpose: string): Buffer {
  if (!/^[a-z0-9][a-z0-9.-]{0,63}$/.test(purpose)) {
    throw new VaultError("INVALID", "bad sub-key purpose label");
  }
  return hkdf(domainKey, Buffer.alloc(0), `hades-vault/v1/sub/${domain}/${purpose}`);
}

/**
 * Holds the master key while the vault is unlocked and derives one key per domain:
 * `HKDF-SHA256(master, salt = "hades-vault/v1/" + vaultId, info = "hades-vault/v1/domain/" + domain)`.
 * HKDF outputs for different `info` are independent, so one domain key says nothing about
 * another or about the master.
 */
export class KeyRing {
  #master: Buffer | undefined;
  readonly #vaultId: string;
  readonly #cache = new Map<string, Buffer>();
  readonly #aeads = new Map<string, AeadKey>();
  constructor(master: Uint8Array, vaultId: string) {
    this.#master = Buffer.from(master);
    this.#vaultId = vaultId;
  }
  get locked(): boolean {
    return this.#master === undefined;
  }
  #requireMaster(): Buffer {
    if (!this.#master) throw new VaultError("LOCKED", "the vault is locked");
    return this.#master;
  }
  /** The master key itself, for re-wrapping. Returns the live buffer; do not keep it. */
  master(): Buffer {
    return this.#requireMaster();
  }
  /** Constant-time check that `candidate` is this ring's master key. */
  isMaster(candidate: Uint8Array): boolean {
    return constantTimeEqual(this.#requireMaster(), candidate);
  }
  /**
   * A 32-byte key for a domain, or for a named purpose inside a domain (`sub`). Returns the
   * cached buffer: it is zeroed by `zeroize()`, so callers must not hold it past a lock.
   */
  key(domain: Domain, sub?: string): Buffer {
    Domain.parse(domain);
    const label = sub === undefined ? domain : `${domain}/${sub}`;
    const hit = this.#cache.get(label);
    if (hit) {
      this.#requireMaster();
      return hit;
    }
    // Sub-keys come from the domain key, not the master, so a holder of one domain key can
    // derive its own sub-keys and nothing else.
    const k =
      sub === undefined
        ? hkdf(
            this.#requireMaster(),
            `hades-vault/v1/${this.#vaultId}`,
            `hades-vault/v1/domain/${domain}`,
          )
        : deriveSubKey(this.key(domain), domain, sub);
    this.#cache.set(label, k);
    return k;
  }
  /**
   * An AEAD key (with its encryption counter) for a domain or sub-purpose. It reads the key
   * from this ring on every use, so after `zeroize()` it throws `LOCKED` rather than working
   * from a stale copy.
   */
  aead(domain: Domain, sub?: string): AeadKey {
    const label = sub === undefined ? domain : `${domain}/${sub}`;
    let a = this.#aeads.get(label);
    if (!a) {
      a = new AeadKey(() => this.key(domain, sub));
      this.#aeads.set(label, a);
    }
    return a;
  }
  zeroize(): void {
    for (const k of this.#cache.values()) zeroize(k);
    this.#cache.clear();
    this.#aeads.clear();
    zeroize(this.#master);
    this.#master = undefined;
  }
}
