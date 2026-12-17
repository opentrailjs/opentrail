import type { Logger } from "./plugin";

/** `audit`, or any handler that takes a standard `Request` and returns a `Response`. */
export type FetchHandler =
  | ((request: Request) => Response | Promise<Response>)
  | { handler(request: Request): Promise<Response>; options?: object };

/** The handler function of `audit` or of a plain function. */
export function fetchHandler(target: FetchHandler): (request: Request) => Promise<Response> {
  return typeof target === "function" ? async (request) => target(request) : (request) => target.handler(request);
}

/** Where a mount helper reports a failure that `audit.handler` didn't turn into a response. */
export function mountLogger(target: FetchHandler): Logger {
  return (typeof target === "object" && (target.options as { logger?: Logger } | undefined)?.logger) || console;
}

/** The answer when the handler throws: the same shape as `audit.handler`'s own errors. */
export function internalError(): Response {
  return Response.json(
    { error: { code: "INTERNAL_ERROR", message: "Something went wrong reading audit events." } },
    { status: 500 },
  );
}
