import { OpentrailError } from "./errors";

/** One error a route can answer with, as Better Auth's: `{ error: { code, message } }` on the wire. */
export type RawError<K extends string = string> = {
  readonly code: K;
  message: string;
};

/** A code in UPPER_SNAKE_CASE: letters, digits and _, upper case. */
type CheckedCodes<T> = {
  [K in keyof T]: K extends string
    ? K extends Uppercase<K>
      ? K extends `${string}${" " | "-" | "." | "/" | ":"}${string}`
        ? never
        : T[K]
      : never
    : never;
};

/**
 * Makes a plugin's error codes, as Better Auth's `defineErrorCodes`: each
 * becomes `{ code, message }`, for `APIError` and `$ERROR_CODES`.
 *
 * ```ts
 * export const STATS_ERRORS = defineErrorCodes({ STATS_DISABLED: "Stats are off for this team." });
 * throw new APIError("FORBIDDEN", STATS_ERRORS.STATS_DISABLED);
 * ```
 */
export function defineErrorCodes<const T extends Record<string, string>>(
  codes: T & CheckedCodes<T>,
): { [K in keyof T & string]: RawError<K> } {
  const out: Record<string, RawError> = {};
  for (const [code, message] of Object.entries(codes)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(code)) {
      throw new OpentrailError("CONFIG", `Error code "${code}" must be in UPPER_SNAKE_CASE, such as STATS_DISABLED.`);
    }
    out[code] = Object.defineProperty({ code, message }, "toString", { value: () => code, enumerable: false });
  }
  return out as never;
}

/** The handler's own codes. In `audit.$ERROR_CODES`, they win over a plugin's with the same name. */
export const BASE_ERROR_CODES = defineErrorCodes({
  INVALID_QUERY: "The query is not valid.",
  INVALID_CURSOR: "The cursor is not valid. Start again from the first page.",
  FORBIDDEN: "Not allowed to read these audit events.",
  NOT_FOUND: "Not found.",
  METHOD_NOT_ALLOWED: "Method not allowed.",
  PAYLOAD_TOO_LARGE: "The request body is too large.",
  TOO_MANY_REQUESTS: "Too many requests. Please try again later.",
  INVALID_ORIGIN: "This origin may not send requests with cookies here.",
  MISSING_OR_NULL_ORIGIN: "A request with cookies needs an Origin or Referer header.",
  INTERNAL_ERROR: "Something went wrong reading audit events.",
});

const STATUS = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  PAYMENT_REQUIRED: 402,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  NOT_ACCEPTABLE: 406,
  REQUEST_TIMEOUT: 408,
  CONFLICT: 409,
  GONE: 410,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  UNPROCESSABLE_ENTITY: 422,
  LOCKED: 423,
  TOO_MANY_REQUESTS: 429,
  INTERNAL_SERVER_ERROR: 500,
  NOT_IMPLEMENTED: 501,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
  GATEWAY_TIMEOUT: 504,
} as const;

/** An HTTP error status, by name as in Better Auth's `APIError`. */
export type APIErrorStatus = keyof typeof STATUS;

const BRAND: unique symbol = Symbol.for("opentrail.api-error");

/**
 * An error a plugin's route, `onRequest` or `onResponse` throws to answer
 * with a status and a code, as Better Auth's `APIError`. The handler sends
 * `{ error: { code, message } }` and doesn't log it as a failure.
 *
 * ```ts
 * throw new APIError("FORBIDDEN", STATS_ERRORS.STATS_DISABLED);
 * throw new APIError(503, { code: "STATS_BUSY", message: "Try again soon." }, { headers: { "retry-after": "5" } });
 * ```
 */
export class APIError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: HeadersInit | undefined;
  readonly [BRAND] = true;

  constructor(
    status: APIErrorStatus | number,
    error: { code: string; message?: string },
    options: { headers?: HeadersInit } = {},
  ) {
    const code = typeof status === "number" ? status : STATUS[status];
    if (!Number.isInteger(code) || code < 400 || code > 599) {
      throw new TypeError(`APIError needs an error status, 400 to 599, not ${String(status)}.`);
    }
    super(error.message ?? error.code);
    this.name = "APIError";
    this.status = code;
    this.code = error.code;
    this.headers = options.headers;
  }

  /** Whether `error` is an `APIError`, from this copy of Opentrail or another. */
  static is(error: unknown): error is APIError {
    return typeof error === "object" && error !== null && (error as { [BRAND]?: unknown })[BRAND] === true;
  }
}
