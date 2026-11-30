/**
 * Errors raised by vaultd. Messages are written by vaultd itself and never include secret
 * values, argument values or text from the model, so they are safe to log and to return.
 */
export class VaultdError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "VaultdError";
  }
}

export class TokenError extends VaultdError {
  constructor(reason: string) {
    super("token", reason);
    this.name = "TokenError";
  }
}

export class GrantError extends VaultdError {
  constructor(reason: string) {
    super("grant", reason);
    this.name = "GrantError";
  }
}

export class ApprovalError extends VaultdError {
  constructor(reason: string) {
    super("approval", reason);
    this.name = "ApprovalError";
  }
}

export class ReceiptError extends VaultdError {
  constructor(reason: string) {
    super("receipt", reason);
    this.name = "ReceiptError";
  }
}

export class StepUpError extends VaultdError {
  constructor(reason: string) {
    super("step-up", reason);
    this.name = "StepUpError";
  }
}

export class KillSwitchError extends VaultdError {
  constructor(reason: string) {
    super("killed", reason);
    this.name = "KillSwitchError";
  }
}

export class EgressError extends VaultdError {
  constructor(reason: string) {
    super("egress", reason);
    this.name = "EgressError";
  }
}

export class QuarantineError extends VaultdError {
  constructor(reason: string) {
    super("quarantine", reason);
    this.name = "QuarantineError";
  }
}
