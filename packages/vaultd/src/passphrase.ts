/**
 * Presence check against the vault's own keystore: "is this the vault passphrase?" without
 * unlocking anything or touching the audit log. It tries the passphrase against the keystore's
 * wrapped master key (Argon2id, then an AEAD tag check) and throws the key away. There is no
 * string comparison to time: a wrong passphrase simply fails to authenticate. The Argon2id cost
 * also slows guessing, on top of the verifier's lockout.
 */
import type { VaultOpenOptions } from "@hades/vault";

export function keystorePassphraseVerifier(
  dir: string,
  opts: { unsafeTestKdf?: VaultOpenOptions["unsafeTestKdf"] } = {},
): (subject: string, passphrase: string) => Promise<boolean> {
  return async (_subject, passphrase) => {
    if (typeof passphrase !== "string" || passphrase.length === 0 || passphrase.length > 1024)
      return false;
    try {
      // Loaded on first use: a process that only imports the client never loads the vault.
      const { PassphraseWrapper, readKeystore } = await import("@hades/vault");
      const ks = readKeystore(dir);
      const record = ks.wrappers.find((w) => w.kind === "passphrase");
      if (!record) return false;
      const wrapper = new PassphraseWrapper(
        passphrase,
        opts.unsafeTestKdf ? { unsafeTestKdf: opts.unsafeTestKdf } : {},
      );
      const master = await wrapper.unwrap(record, { vaultId: ks.vaultId });
      master.fill(0);
      return true;
    } catch {
      return false;
    }
  };
}
