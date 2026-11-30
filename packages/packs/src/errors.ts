/**
 * Every refusal from the pack loader carries a stable code, so callers and tests can tell a bad
 * file from a policy breach without parsing messages. Messages never echo file contents beyond a
 * short path or name.
 */
export type PackErrorCode =
  | "missing-file"
  | "bad-file"
  | "unlisted-file"
  | "invalid-manifest"
  | "invalid-role"
  | "invalid-sop"
  | "invalid-skill"
  | "above-ceiling"
  | "forbidden-tool"
  | "scan-blocked"
  | "unsatisfiable"
  | "duplicate"
  | "changed-since-load";

export class PackError extends Error {
  constructor(
    readonly code: PackErrorCode,
    message: string,
    /** The pack the problem was found in, when known. */
    readonly pack?: string,
  ) {
    super(message);
    this.name = "PackError";
  }
}

export const fail = (code: PackErrorCode, message: string, pack?: string): never => {
  throw new PackError(code, pack ? `${pack}: ${message}` : message, pack);
};
