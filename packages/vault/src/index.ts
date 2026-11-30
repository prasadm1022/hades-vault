/**
 * Public API of @hades/vault: the storage and crypto half of the trust kernel. Only vaultd (and
 * the CLI that starts it) should import this package; the agent runtime never does.
 */
export {
  Vault,
  VAULT_BLOBS_DIR,
  VAULT_DB_FILE,
  type Unlock,
  type VaultCreateOptions,
  type VaultOpenOptions,
} from "./vault";
export {
  AuditLog,
  AUDIT_MIGRATIONS,
  DEFAULT_CHECKPOINT_EVERY,
  verifyAuditJsonl,
  type AuditAnchor,
  type AuditInput,
  type AuditLogOptions,
  type VerifyResult,
} from "./audit";
export {
  SecretStore,
  SECRET_MIGRATIONS,
  MAX_SECRET_LENGTH,
  MIN_SECRET_LENGTH,
  hostMatches,
  normalizeHost,
  normalizeHostPattern,
  secretHandle,
  secretPath,
  type AccessContext,
  type SecretMeta,
  type SecretStoreOptions,
  type SecretValueSink,
} from "./secrets";
export { BlobStore, type BlobAddress } from "./blobs";
export { Db, assertIdentifier, type Migration, type Row, type SqlValue } from "./db";
export { FieldCipher, type FieldRef } from "./fields";
export {
  EXACT_RULE_ID,
  REDACTION_MARKER,
  Scrubber,
  UNSCRUBBABLE,
  marker,
  scrub,
  type ScrubberOptions,
} from "./scrubber";
export {
  DETECTION_RULES,
  RULE_IDS,
  entropy,
  looksSecret,
  type DetectionRule,
  type Span,
} from "./rules";
export { VaultError, isVaultError, type VaultErrorCode } from "./errors";
export {
  KeyRing,
  PassphraseWrapper,
  RecoveryKeyWrapper,
  keystoreExists,
  readKeystore,
  type KeyWrapper,
} from "./keystore";
export { generateRecoveryKey, parseRecoveryKey } from "./recovery";
export { DEFAULT_KDF_PARAMS, unsafeTestKdfParams, type Argon2idParams } from "./kdf";
