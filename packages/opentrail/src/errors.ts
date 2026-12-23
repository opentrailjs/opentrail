export type OpentrailErrorCode =
  "VALIDATION" | "WRITE_FAILED" | "INVALID_QUERY" | "INVALID_CURSOR" | "PLUGIN" | "CONFIG" | "NOT_FOUND" | "LEGAL_HOLD";

export class OpentrailError extends Error {
  readonly code: OpentrailErrorCode;

  constructor(code: OpentrailErrorCode, message: string, options?: { cause?: unknown }) {
    super(`[opentrail] ${message}`, options);
    this.name = "OpentrailError";
    this.code = code;
  }
}

/**
 * Why the database refused a write, without what was being written: Drizzle's
 * and Prisma's messages quote the whole row, and an app's log is no place for
 * the names, addresses and metadata of its audit events. A driver's own error
 * goes by its message and code, as its other parts (`detail` on Postgres) can
 * quote the row too.
 */
export function failureReason(error: unknown): string {
  // Drizzle's error is the query and its values. What went wrong is its cause.
  if (error instanceof Error && "params" in error && error.cause !== undefined) return failureReason(error.cause);
  if (!(error instanceof Error)) return "unknown error";
  let message = error.message.trim();
  // Prisma's ends with what went wrong, after the call and its values.
  if (error.name.startsWith("PrismaClient")) message = message.slice(message.lastIndexOf("\n") + 1);
  const { code } = error as { code?: unknown };
  if (typeof code !== "string" || message.includes(code)) return message || error.name;
  return message ? `${message} (${code})` : code;
}
