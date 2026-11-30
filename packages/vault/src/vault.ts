/**
 * The vault facade: one object that creates or opens a vault directory and exposes its parts.
 *
 *   <dir>/keystore.json   master key wrapped by the passphrase and by the recovery key (0600)
 *   <dir>/vault.sqlite    secrets, audit log and every other table (0600; WAL and SHM beside it)
 *   <dir>/blobs/aa/bbbb   encrypted content-addressed blobs (files 0600, directories 0700)
 *
 * Wiring done here so nothing is forgotten: the audit log sanitises everything through the
 * scrubber before hashing it, every stored secret value is fed to the scrubber (at open and on
 * every put, rotate and delete), and `lock()` zeroes the keys and makes the scrubber forget the
 * values. Only vaultd should hold a `Vault`; the agent runtime never imports this package.
 */
import { join } from "node:path";
import { existsSync, rmSync } from "node:fs";
import { BlobStore } from "./blobs";
import { zeroize } from "./crypto";
import { Db } from "./db";
import { VaultError } from "./errors";
import { ensureDir } from "./fsutil";
import type { Argon2idParams, UnsafeTestKdfToken } from "./kdf";
import {
  KEYSTORE_FILE,
  KeyRing,
  PassphraseWrapper,
  RecoveryKeyWrapper,
  keystoreExists,
  newKeystore,
  readKeystore,
  unwrapMaster,
  writeKeystore,
  type KeyWrapper,
  type KeystoreFile,
} from "./keystore";
import { generateRecoveryKey } from "./recovery";
import { Scrubber } from "./scrubber";
import { AuditLog } from "./audit";
import { SecretStore } from "./secrets";

export const VAULT_DB_FILE = "vault.sqlite";
export const VAULT_BLOBS_DIR = "blobs";

/** How to unlock an existing vault. */
export type Unlock =
  | { passphrase: string }
  | { recoveryKey: string }
  /** Any other wrapper, for example an OS keychain (HV-113). */
  | { wrapper: KeyWrapper };

interface CommonOptions {
  dir: string;
  /** Clock for timestamps; defaults to the system clock. */
  now?: () => Date;
  /** Audit checkpoint cadence (entries). */
  checkpointEvery?: number;
  /** Refuse to hand out secrets that have no host binding. */
  requireHostBinding?: boolean;
  /** TEST ONLY: tiny Argon2id parameters. Never pass this outside tests. */
  unsafeTestKdf?: UnsafeTestKdfToken;
}

export interface VaultCreateOptions extends CommonOptions {
  passphrase: string;
  /** Argon2id parameters; the production default if omitted. */
  kdf?: Argon2idParams;
}

export interface VaultOpenOptions extends CommonOptions {
  unlock: Unlock;
}

function passphraseWrapper(passphrase: string, o: VaultCreateOptions | VaultOpenOptions) {
  const params = o.unsafeTestKdf ?? ("kdf" in o ? o.kdf : undefined);
  return new PassphraseWrapper(passphrase, {
    ...(params ? { params } : {}),
    ...(o.unsafeTestKdf ? { unsafeTestKdf: o.unsafeTestKdf } : {}),
  });
}

function wrapperFor(unlock: Unlock, o: VaultOpenOptions): { wrapper: KeyWrapper; method: string } {
  if ("passphrase" in unlock) {
    return { wrapper: passphraseWrapper(unlock.passphrase, o), method: "passphrase" };
  }
  if ("recoveryKey" in unlock) {
    return { wrapper: new RecoveryKeyWrapper(unlock.recoveryKey), method: "recovery-key" };
  }
  return { wrapper: unlock.wrapper, method: unlock.wrapper.kind };
}

export class Vault {
  readonly dir: string;
  /** Random id of this vault, stored in the keystore. */
  readonly id: string;
  readonly db: Db;
  /** Hash-chained audit log; implements `AuditPort`. */
  readonly audit: AuditLog;
  readonly secrets: SecretStore;
  readonly blobs: BlobStore;
  /** Redacts every value this vault holds, and anything shaped like a secret. */
  readonly scrubber: Scrubber;
  readonly #keys: KeyRing;
  readonly #now: () => Date;
  #closed = false;

  private constructor(parts: {
    dir: string;
    id: string;
    db: Db;
    audit: AuditLog;
    secrets: SecretStore;
    blobs: BlobStore;
    scrubber: Scrubber;
    keys: KeyRing;
    now: () => Date;
  }) {
    this.dir = parts.dir;
    this.id = parts.id;
    this.db = parts.db;
    this.audit = parts.audit;
    this.secrets = parts.secrets;
    this.blobs = parts.blobs;
    this.scrubber = parts.scrubber;
    this.#keys = parts.keys;
    this.#now = parts.now;
  }

  /**
   * Creates a new vault in `dir` (made if missing, mode 0700) and returns it unlocked, together
   * with the recovery key. The recovery key is shown once: it is not stored anywhere, so losing
   * both it and the passphrase loses the vault. Refuses to touch a directory that already holds
   * a vault.
   */
  static async create(opts: VaultCreateOptions): Promise<{ vault: Vault; recoveryKey: string }> {
    const dir = opts.dir;
    ensureDir(dir);
    if (keystoreExists(dir) || existsSync(join(dir, VAULT_DB_FILE))) {
      throw new VaultError("EXISTS", "this directory already holds a vault");
    }
    const now = opts.now ?? (() => new Date());
    const recovery = generateRecoveryKey();
    const recoveryWrapper = new RecoveryKeyWrapper(recovery.bytes);
    let master: Buffer | undefined;
    let written = false;
    try {
      const made = await newKeystore(
        [passphraseWrapper(opts.passphrase, opts), recoveryWrapper],
        now(),
      );
      master = made.master;
      writeKeystore(dir, made.ks);
      written = true;
      const vault = Vault.#assemble(dir, made.ks, master, opts);
      vault.audit.appendSync({
        actor: "vault",
        action: "vault.create",
        data: { vaultId: made.ks.vaultId },
      });
      return { vault, recoveryKey: recovery.text };
    } catch (e) {
      // Nothing was handed out, so leave no half-made vault behind (the directory was empty of
      // vault files when we started).
      if (written) {
        for (const f of [
          KEYSTORE_FILE,
          VAULT_DB_FILE,
          `${VAULT_DB_FILE}-wal`,
          `${VAULT_DB_FILE}-shm`,
        ]) {
          rmSync(join(dir, f), { force: true });
        }
      }
      throw e;
    } finally {
      zeroize(master, recovery.bytes);
      recoveryWrapper.zeroize();
    }
  }

  /** Opens an existing vault. A wrong passphrase or recovery key fails with `UNLOCK_FAILED`. */
  static async open(opts: VaultOpenOptions): Promise<Vault> {
    const ks = readKeystore(opts.dir);
    const { wrapper, method } = wrapperFor(opts.unlock, opts);
    let master: Buffer | undefined;
    try {
      master = await unwrapMaster(ks, wrapper);
      const vault = Vault.#assemble(opts.dir, ks, master, opts);
      vault.audit.appendSync({ actor: "vault", action: "vault.unlock", data: { method } });
      return vault;
    } finally {
      zeroize(master);
      if (wrapper instanceof RecoveryKeyWrapper) wrapper.zeroize();
    }
  }

  static #assemble(dir: string, ks: KeystoreFile, master: Buffer, o: CommonOptions): Vault {
    const now = o.now ?? (() => new Date());
    const keys = new KeyRing(master, ks.vaultId); // Keeps its own copy of the master key.
    let db: Db | undefined;
    try {
      db = Db.open(join(dir, VAULT_DB_FILE));
      const scrubber = new Scrubber();
      const audit = new AuditLog({
        db,
        keys,
        now,
        sanitize: scrubber.sanitize,
        ...(o.checkpointEvery !== undefined ? { checkpointEvery: o.checkpointEvery } : {}),
      });
      const secrets = new SecretStore({
        db,
        keys,
        audit,
        now,
        ...(o.requireHostBinding !== undefined ? { requireHostBinding: o.requireHostBinding } : {}),
      });
      secrets.attachSink(scrubber); // Feeds every stored value to the scrubber, now and later.
      const blobs = new BlobStore(join(dir, VAULT_BLOBS_DIR), keys);
      blobs.recover();
      return new Vault({ dir, id: ks.vaultId, db, audit, secrets, blobs, scrubber, keys, now });
    } catch (e) {
      keys.zeroize();
      db?.close();
      throw e;
    }
  }

  get locked(): boolean {
    return this.#keys.locked;
  }

  /**
   * Zeroes the keys and makes the scrubber forget every value. Afterwards every store throws
   * `LOCKED`; open the vault again to use it. Safe to call twice. The `vault.lock` entry is
   * written first, while the audit key still exists.
   */
  lock(): void {
    if (this.#keys.locked) return;
    try {
      this.audit.appendSync({ actor: "vault", action: "vault.lock", data: {} });
    } catch {
      // Locking must succeed even if the log cannot be written.
    } finally {
      this.audit.lock();
      this.scrubber.clear();
      this.#keys.zeroize();
    }
  }

  /** Locks, then closes the database. The object cannot be used afterwards. */
  close(): void {
    if (this.#closed) return;
    this.lock();
    this.#closed = true;
    this.db.close();
  }

  /** The current time as the vault sees it (its injected clock). */
  now(): Date {
    return this.#now();
  }
}
