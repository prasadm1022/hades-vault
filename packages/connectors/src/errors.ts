/**
 * Connector errors carry a stable code and fixed text. They never carry an upstream body, a
 * request payload, a header or a credential: those can hold personal data or secrets, and an
 * error is what ends up in logs, traces and model context.
 */
export type ConnectorErrorCode =
  | "invalid-config"
  | "invalid-input"
  | "unknown-operation"
  | "idempotency-key-required"
  | "host-not-allowed"
  | "unauthorized"
  | "forbidden"
  | "not-found"
  | "conflict"
  | "invalid-request"
  | "rate-limited"
  | "upstream-error"
  | "network"
  | "bad-response"
  | "too-large"
  | "pagination-loop"
  | "pagination-limit"
  | "aborted";

const TEXT: Record<ConnectorErrorCode, string> = {
  "invalid-config": "the connector is not configured correctly",
  "invalid-input": "the input does not match the operation",
  "unknown-operation": "the connector has no such operation",
  "idempotency-key-required": "a write needs an idempotency key (8 to 128 safe characters)",
  "host-not-allowed": "the request would leave the connector's allowed hosts",
  unauthorized: "the service refused the credential",
  forbidden: "the credential is not allowed to do this",
  "not-found": "the service has no such resource",
  conflict: "the service reports a conflict with the current state",
  "invalid-request": "the service rejected the request",
  "rate-limited": "the service is rate limiting this connector",
  "upstream-error": "the service failed",
  network: "the service could not be reached",
  "bad-response": "the service answered in an unexpected form",
  "too-large": "the service's answer was too large",
  "pagination-loop": "the service repeated a page cursor",
  "pagination-limit": "the listing is larger than the allowed limit",
  aborted: "the call was aborted",
};

export interface ConnectorErrorDetail {
  status?: number;
  attempts?: number;
  retryAfterMs?: number;
}

export class ConnectorError extends Error {
  override readonly name = "ConnectorError";
  constructor(
    readonly code: ConnectorErrorCode,
    readonly detail: ConnectorErrorDetail = {},
    /** Extra fixed words, such as the names of the input fields that failed. Never values. */
    note?: string,
  ) {
    super(note ? `${TEXT[code]}: ${note}` : TEXT[code]);
  }

  toJSON(): { code: ConnectorErrorCode; message: string } & ConnectorErrorDetail {
    return { code: this.code, message: this.message, ...this.detail };
  }
}

export const isConnectorError = (e: unknown): e is ConnectorError => e instanceof ConnectorError;
