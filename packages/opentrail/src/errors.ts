export type OpentrailErrorCode =
  | "VALIDATION"
  | "WRITE_FAILED"
  | "INVALID_QUERY"
  | "INVALID_CURSOR"
  | "PLUGIN"
  | "CONFIG"
  | "NOT_FOUND"
  | "LEGAL_HOLD";

export class OpentrailError extends Error {
  readonly code: OpentrailErrorCode;

  constructor(code: OpentrailErrorCode, message: string, options?: { cause?: unknown }) {
    super(`[opentrail] ${message}`, options);
    this.name = "OpentrailError";
    this.code = code;
  }
}
