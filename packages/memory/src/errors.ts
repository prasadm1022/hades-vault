export type MemoryErrorCode = "invalid-input" | "not-found" | "forbidden" | "conflict";

export class MemoryError extends Error {
  constructor(
    readonly code: MemoryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "MemoryError";
  }
}

export const fail = (code: MemoryErrorCode, message: string): never => {
  throw new MemoryError(code, message);
};
