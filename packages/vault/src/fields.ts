/**
 * Field-level encryption for sensitive SQLite columns.
 *
 * AAD = `hades-vault/v1/field/<table>.<column>.<rowId>`. A ciphertext copied to another row,
 * another column or another table therefore fails to decrypt. Table and column names are
 * restricted to `[A-Za-z_][A-Za-z0-9_]*` (no dots), so the AAD parses unambiguously whatever
 * the row id contains. Callers must use a row id that never changes for the row's lifetime
 * (a primary key), and must not reuse a row id after deleting a row if stale copies of the old
 * ciphertext could be replayed; use random ids.
 *
 * The AAD does not stop an OLDER ciphertext of the same row being put back. A caller that must
 * stop that appends a version counter to the row id (`${id}.${version}`) and bumps it on every
 * re-seal, with the counter kept in a plaintext column it also checks against the sealed copy:
 * the secret store does this. The decimal counter has no dot, so the AAD still splits
 * unambiguously on its last dot.
 */
import type { Domain } from "@hades/schemas";
import { assertIdentifier } from "./db";
import { VaultError } from "./errors";
import type { KeyRing } from "./keystore";

export interface FieldRef {
  table: string;
  column: string;
  rowId: string | number | bigint;
}

export class FieldCipher {
  readonly domain: Domain;
  readonly #keys: KeyRing;

  constructor(keys: KeyRing, domain: Domain) {
    this.#keys = keys;
    this.domain = domain;
  }

  // The ring owns the key bytes, so a locked ring makes every call here throw LOCKED.
  #key() {
    return this.#keys.aead(this.domain, "field");
  }

  static aad(ref: FieldRef): string {
    assertIdentifier(ref.table, "table name");
    assertIdentifier(ref.column, "column name");
    const id = String(ref.rowId);
    if (id.length === 0) throw new VaultError("INVALID", "row id must not be empty");
    return `hades-vault/v1/field/${ref.table}.${ref.column}.${id}`;
  }

  encrypt(ref: FieldRef, value: Uint8Array | string): Buffer {
    const aad = FieldCipher.aad(ref);
    return this.#key().encrypt(typeof value === "string" ? Buffer.from(value, "utf8") : value, aad);
  }

  decrypt(ref: FieldRef, envelope: Uint8Array): Buffer {
    const aad = FieldCipher.aad(ref);
    return this.#key().decrypt(envelope, aad);
  }

  encryptJson(ref: FieldRef, value: unknown): Buffer {
    return this.encrypt(ref, JSON.stringify(value));
  }

  decryptJson<T = unknown>(ref: FieldRef, envelope: Uint8Array): T {
    return JSON.parse(this.decrypt(ref, envelope).toString("utf8")) as T;
  }

  decryptString(ref: FieldRef, envelope: Uint8Array): string {
    return this.decrypt(ref, envelope).toString("utf8");
  }
}
