import { createPublicKey, KeyObject, sign as edSign, verify as edVerify } from "node:crypto";
import {
  canonicalJson,
  IsoTimestamp,
  SemVer,
  Sha256Hex,
  sha256Hex,
  SkillName,
  type SkillLevel,
  type SkillManifest,
} from "@hades/schemas";
import semver from "semver";
import { z } from "zod";
import { SkillError } from "./errors";

/*
 * Signing keys are always passed in by the caller. This package never generates, stores or
 * caches a private key. The org-security key is held by the security lead on hardware and is
 * never given to an agent; an agent may hold only public keys (the Keyring).
 */

/** Which levels a key role may sign for. */
export const KeyRole = z.enum(["org-security", "author"]);
export type KeyRole = z.infer<typeof KeyRole>;

const ROLE_LEVELS: Record<KeyRole, readonly SkillLevel[]> = {
  "org-security": ["personal", "team", "department", "company"],
  author: ["personal"],
};

export const roleMaySignFor = (role: KeyRole, level: SkillLevel): boolean =>
  ROLE_LEVELS[role].includes(level);

/** Levels that refuse to install without a valid signature from an allowed role. */
export const SIGNATURE_REQUIRED_LEVELS: readonly SkillLevel[] = ["team", "department", "company"];

export const SkillSignature = z.strictObject({
  name: SkillName,
  version: SemVer,
  contentHash: Sha256Hex,
  signedAt: IsoTimestamp,
  keyId: z.string().regex(/^ed25519:[a-f0-9]{16}$/),
  /** base64 ed25519 signature over canonicalJson of the other fields plus a domain tag. */
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
});
export type SkillSignature = z.infer<typeof SkillSignature>;

const SIG_DOMAIN = "hades-skill-signature/1";
const REVOCATION_DOMAIN = "hades-skill-revocations/1";

function asEd25519Public(key: KeyObject | string): KeyObject {
  let k: KeyObject;
  try {
    k = typeof key === "string" ? createPublicKey(key) : key;
  } catch {
    throw new SkillError("bad-key", "not a public key");
  }
  if (k.type === "private") k = createPublicKey(k);
  if (k.type !== "public" || k.asymmetricKeyType !== "ed25519") {
    throw new SkillError("bad-key", "expected an ed25519 public key");
  }
  return k;
}

function asEd25519Private(key: KeyObject): KeyObject {
  if (
    !(key instanceof KeyObject) ||
    key.type !== "private" ||
    key.asymmetricKeyType !== "ed25519"
  ) {
    throw new SkillError("bad-key", "expected an ed25519 private KeyObject");
  }
  return key;
}

/** Key id: `ed25519:` plus the first 16 hex chars of sha256 over the SPKI DER encoding. */
export function keyIdFor(key: KeyObject | string): string {
  const pub = asEd25519Public(key);
  return `ed25519:${sha256Hex(new Uint8Array(pub.export({ type: "spki", format: "der" }))).slice(0, 16)}`;
}

export interface KeyEntry {
  keyId: string;
  role: KeyRole;
  publicKey: KeyObject;
  /** Free text for humans, e.g. "security lead YubiKey 2026". */
  label?: string;
}

/** Public keys this deployment trusts, each with an explicit role. */
export class Keyring {
  private readonly keys = new Map<string, KeyEntry>();

  /** Add a public key. Returns its key id. Adding a private key adds only its public half. */
  add(publicKey: KeyObject | string, role: KeyRole, label?: string): string {
    const pub = asEd25519Public(publicKey);
    const keyId = keyIdFor(pub);
    const existing = this.keys.get(keyId);
    if (existing && existing.role !== role) {
      // One key, one role: a key cannot be both an author key and the org key.
      throw new SkillError("bad-key", `key ${keyId} is already registered as ${existing.role}`);
    }
    this.keys.set(keyId, { keyId, role: KeyRole.parse(role), publicKey: pub, label });
    return keyId;
  }

  get(keyId: string): KeyEntry | undefined {
    return this.keys.get(keyId);
  }

  list(): KeyEntry[] {
    return [...this.keys.values()].sort((a, b) => (a.keyId < b.keyId ? -1 : 1));
  }
}

const sigPayload = (s: Omit<SkillSignature, "signature">): Buffer =>
  Buffer.from(
    canonicalJson({
      domain: SIG_DOMAIN,
      name: s.name,
      version: s.version,
      contentHash: s.contentHash,
      signedAt: s.signedAt,
      keyId: s.keyId,
    }),
  );

/**
 * Produce a SKILL.sig.json for a skill. Run by the human key holder's tooling (the CLI on the
 * security lead's machine with a hardware-backed key), never inside an agent run.
 */
export function signSkill(
  ref: { name: string; version: string; contentHash: string },
  privateKey: KeyObject,
  opts: { now?: Date } = {},
): SkillSignature {
  const priv = asEd25519Private(privateKey);
  const unsigned = {
    name: SkillName.parse(ref.name),
    version: SemVer.parse(ref.version),
    contentHash: Sha256Hex.parse(ref.contentHash),
    signedAt: (opts.now ?? new Date()).toISOString(),
    keyId: keyIdFor(priv),
  };
  const signature = edSign(null, sigPayload(unsigned), priv).toString("base64");
  return SkillSignature.parse({ ...unsigned, signature });
}

export function parseSignatureFile(text: string): SkillSignature {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SkillError("signature-invalid", "SKILL.sig.json is not JSON", {
      reason: "bad-format",
    });
  }
  const res = SkillSignature.safeParse(raw);
  if (!res.success) {
    throw new SkillError("signature-invalid", "SKILL.sig.json does not match the schema", {
      reason: "bad-format",
    });
  }
  return res.data;
}

export const serializeSignature = (sig: SkillSignature): string =>
  JSON.stringify(SkillSignature.parse(sig), null, 2) + "\n";

// ---------------------------------------------------------------------------------------------
// Revocation list
// ---------------------------------------------------------------------------------------------

export const RevocationEntry = z.strictObject({
  name: SkillName,
  version: SemVer,
  /** When set, only this exact content is revoked; when absent, every build of name@version. */
  contentHash: Sha256Hex.optional(),
  reason: z.string().max(500),
});
export type RevocationEntry = z.infer<typeof RevocationEntry>;

export const RevocationListBody = z.strictObject({
  /** Strictly increasing; a verifier refuses a list older than the newest it has accepted. */
  sequence: z.int().nonnegative(),
  issuedAt: IsoTimestamp,
  entries: z.array(RevocationEntry).default([]),
  /** Signatures by these keys are refused whatever they sign. */
  revokedKeys: z.array(z.string()).default([]),
});
export type RevocationListBody = z.infer<typeof RevocationListBody>;

export const SignedRevocationList = z.strictObject({
  body: RevocationListBody,
  keyId: z.string(),
  signature: z.string(),
});
export type SignedRevocationList = z.infer<typeof SignedRevocationList>;

const revocationPayload = (body: RevocationListBody, keyId: string): Buffer =>
  Buffer.from(canonicalJson({ domain: REVOCATION_DOMAIN, body, keyId }));

/** Sign a revocation list with the org-security key (passed in by the key holder). */
export function signRevocationList(
  body: z.input<typeof RevocationListBody>,
  privateKey: KeyObject,
): SignedRevocationList {
  const priv = asEd25519Private(privateKey);
  const parsed = RevocationListBody.parse(body);
  const keyId = keyIdFor(priv);
  const signature = edSign(null, revocationPayload(parsed, keyId), priv).toString("base64");
  return { body: parsed, keyId, signature };
}

/** A verified revocation list. Construct only through `RevocationList.verify`. */
/** A version without its `+build` suffix. */
const withoutBuild = (v: string): string => v.split("+", 1)[0] as string;

export class RevocationList {
  private constructor(readonly body: RevocationListBody) {}

  /** The empty list, for deployments that have never issued one. */
  static empty(): RevocationList {
    return new RevocationList({
      sequence: 0,
      issuedAt: new Date(0).toISOString(),
      entries: [],
      revokedKeys: [],
    });
  }

  /**
   * Verify a signed list. It must be signed by an org-security key in the keyring and not be
   * older than `minSequence` (protects against replaying an old list that predates a revocation).
   *
   * Semantics for key revocation:
   * - A list may not revoke the key that signed it. To retire the org key, a second org-security
   *   key (the rotation key, already in the keyring) signs the list that revokes the first.
   * - With `previous` (the list currently in force), a key it revokes can never sign a successor,
   *   and a successor may not drop a key revocation: revoked keys stay revoked, so an attacker
   *   holding a revoked key cannot publish a list that un-revokes it.
   * Skills signed by a revoked key are then refused by `verifySkill` (`key-revoked`), whether or
   * not the list names them.
   */
  static verify(
    signed: unknown,
    keyring: Keyring,
    opts: { minSequence?: number; previous?: RevocationList } = {},
  ): RevocationList {
    const res = SignedRevocationList.safeParse(signed);
    if (!res.success) throw new SkillError("revocation-list-invalid", "malformed revocation list");
    const { body, keyId, signature } = res.data;
    const key = keyring.get(keyId);
    if (!key || key.role !== "org-security") {
      throw new SkillError("revocation-list-invalid", "revocation list not signed by an org key");
    }
    const ok = edVerify(
      null,
      revocationPayload(body, keyId),
      key.publicKey,
      Buffer.from(signature, "base64"),
    );
    if (!ok) throw new SkillError("revocation-list-invalid", "revocation list signature is bad");
    if (body.revokedKeys.includes(keyId)) {
      throw new SkillError("revocation-list-invalid", "revocation list signed by a revoked key");
    }
    const { previous } = opts;
    const minSequence = opts.minSequence ?? previous?.sequence;
    if (minSequence !== undefined && body.sequence < minSequence) {
      throw new SkillError("revocation-list-invalid", "revocation list is older than the current");
    }
    if (previous) {
      if (previous.isKeyRevoked(keyId)) {
        throw new SkillError(
          "revocation-list-invalid",
          "revocation list signed by a key the current list revokes",
        );
      }
      if (previous.body.revokedKeys.some((k) => !body.revokedKeys.includes(k))) {
        throw new SkillError(
          "revocation-list-invalid",
          "revocation list drops a key revocation of the current list",
        );
      }
    }
    return new RevocationList(body);
  }

  get sequence(): number {
    return this.body.sequence;
  }

  isKeyRevoked(keyId: string): boolean {
    return this.body.revokedKeys.includes(keyId);
  }

  /** The matching entry if name@version (with this content) is revoked. */
  find(name: string, version: string, contentHash: string): RevocationEntry | undefined {
    // Build metadata does not make a different release (F22): `1.0.0+x` is `1.0.0` here, so a
    // revocation of one names the other. The registry refuses such versions at install; this
    // covers a caller that checks a skill it did not install.
    const core = withoutBuild(version);
    return this.body.entries.find(
      (e) =>
        e.name === name &&
        withoutBuild(e.version) === core &&
        (e.contentHash === undefined || e.contentHash === contentHash),
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------------------------

export type VerifyFailure =
  | "missing-signature"
  | "name-mismatch"
  | "version-mismatch"
  | "content-tampered"
  | "unknown-key"
  | "key-revoked"
  | "key-not-allowed-for-level"
  | "bad-signature"
  | "revoked"
  | "downgrade";

export type VerifyResult =
  | { ok: true; keyId: string; role: KeyRole }
  | { ok: false; reason: VerifyFailure; message: string };

export interface VerifyInput {
  manifest: Pick<SkillManifest, "name" | "version">;
  /** The content hash recomputed from the files on disk, not the one in the signature. */
  contentHash: string;
  signature: SkillSignature | undefined;
  keyring: Keyring;
  level: SkillLevel;
  revocations?: RevocationList;
  /** The lowest acceptable version (the one currently pinned or installed). */
  minVersion?: string;
}

const fail = (reason: VerifyFailure, message: string): VerifyResult => ({
  ok: false,
  reason,
  message,
});

/**
 * Verify a skill's signature. Checks run cheapest-first but every check must pass; any failure
 * is a refusal. Revocation and downgrade are checked even before the signature, so a revoked
 * skill is refused even with a perfectly valid signature.
 */
export function verifySkill(input: VerifyInput): VerifyResult {
  const { manifest, contentHash, signature: sig, keyring, level, revocations } = input;
  const revoked = revocations?.find(manifest.name, manifest.version, contentHash);
  if (revoked) return fail("revoked", `${manifest.name}@${manifest.version} is revoked`);
  if (input.minVersion !== undefined && semver.lt(manifest.version, input.minVersion)) {
    return fail("downgrade", `${manifest.version} is older than pinned ${input.minVersion}`);
  }
  if (!sig) return fail("missing-signature", "no SKILL.sig.json");
  if (sig.name !== manifest.name) return fail("name-mismatch", "signature is for another skill");
  if (sig.version !== manifest.version) {
    return fail("version-mismatch", "signature is for another version");
  }
  if (sig.contentHash !== contentHash) {
    return fail("content-tampered", "files changed since signing");
  }
  const key = keyring.get(sig.keyId);
  if (!key) return fail("unknown-key", `key ${sig.keyId} is not in the keyring`);
  if (revocations?.isKeyRevoked(sig.keyId)) return fail("key-revoked", `key ${sig.keyId} revoked`);
  if (!roleMaySignFor(key.role, level)) {
    return fail("key-not-allowed-for-level", `${key.role} keys may not sign for ${level}`);
  }
  const { signature, ...unsigned } = sig;
  const ok = edVerify(null, sigPayload(unsigned), key.publicKey, Buffer.from(signature, "base64"));
  if (!ok) return fail("bad-signature", "signature does not verify");
  return { ok: true, keyId: key.keyId, role: key.role };
}
