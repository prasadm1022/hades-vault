/** Every refusal in this package is an OrgError with a stable code, so callers can branch on it. */
export type OrgErrorCode =
  | "not-found"
  | "invalid-state"
  | "invalid-input"
  | "card-not-approved"
  | "card-mismatch"
  | "card-already-applied"
  | "unknown-role"
  | "no-veto-power"
  | "vetoed"
  | "budget"
  | "employee-inactive"
  | "not-team-member";

export class OrgError extends Error {
  constructor(
    readonly code: OrgErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OrgError";
  }
}

export const fail = (code: OrgErrorCode, message: string): never => {
  throw new OrgError(code, message);
};
