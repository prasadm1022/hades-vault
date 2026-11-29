/**
 * Errors thrown by the vault. Messages are fixed strings chosen by the vault: they never
 * contain a secret value, a key, a passphrase or decrypted content.
 */
export type VaultErrorCode =
  /** Wrong passphrase, wrong recovery key or a damaged wrapped key. One code, no oracle. */
  | "UNLOCK_FAILED"
  /** The vault has been locked; keys are gone. */
  | "LOCKED"
  /** Authenticated decryption or an integrity check failed. */
  | "INTEGRITY"
  /** A file or argument failed validation. */
  | "INVALID"
  /** KDF parameters below the production floor. */
  | "KDF_BELOW_FLOOR"
  | "NOT_FOUND"
  | "EXISTS"
  /** A secret was asked for a host it is not bound to. */
  | "HOST_NOT_ALLOWED"
  /** A safety limit was hit (for example the per-key encryption budget). */
  | "LIMIT";

export class VaultError extends Error {
  readonly code: VaultErrorCode;
  constructor(code: VaultErrorCode, message: string) {
    super(message);
    this.name = "VaultError";
    this.code = code;
  }
}

export const isVaultError = (e: unknown, code?: VaultErrorCode): e is VaultError =>
  e instanceof VaultError && (code === undefined || e.code === code);
