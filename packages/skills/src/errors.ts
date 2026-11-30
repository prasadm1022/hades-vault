/**
 * Every refusal in this package is a SkillError with a stable code, so callers (registry, CLI,
 * console) can branch on the reason without parsing messages. Messages never contain file
 * contents beyond short, JSON-escaped excerpts.
 */
export type SkillErrorCode =
  | "bad-front-matter"
  | "invalid-manifest"
  | "unknown-key"
  | "missing-skill-md"
  | "symlink-refused"
  | "unsupported-file-type"
  | "bad-path"
  | "file-too-large"
  | "skill-too-large"
  | "too-many-files"
  | "scan-blocked"
  | "signature-required"
  | "signature-invalid"
  | "revoked"
  | "downgrade"
  | "version-exists"
  | "not-installed"
  | "tampered-at-rest"
  | "bad-level-change"
  | "revocation-list-invalid"
  | "bad-key"
  | "not-found";

export class SkillError extends Error {
  override readonly name = "SkillError";
  constructor(
    readonly code: SkillErrorCode,
    message: string,
    /** Structured detail, e.g. scan findings or the verification failure reason. */
    readonly detail?: unknown,
  ) {
    super(`${code}: ${message}`);
  }
}
