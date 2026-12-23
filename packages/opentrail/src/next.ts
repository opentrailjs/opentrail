import { type FetchHandler, fetchHandler } from "./fetch-handler";
import type { ContextRunner, HelperOptions } from "./integrations";
import { requestContext } from "./request";

export type WithOpentrailOptions = HelperOptions<Request>;

/**
 * Wraps a Next.js route handler so every event logged inside it gets the
 * actor, IP, user agent and request id.
 *
 * ```ts
 * export const POST = withOpentrail(audit, async (req) => { ... }, { getActor });
 * ```
 *
 * In server actions, which have no `Request`, call `audit.withContext()` directly.
 */
export function withOpentrail<Args extends unknown[], R, Req extends Request = Request>(
  audit: ContextRunner,
  // Next's own NextRequest is a Request with more on it.
  handler: (request: Req, ...args: Args) => R | Promise<R>,
  options: WithOpentrailOptions = {},
): (request: Req, ...args: Args) => Promise<R> {
  return async (request, ...args) => {
    const actor = (await options.getActor?.(request)) ?? undefined;
    const organizationId = (await options.getOrganizationId?.(request)) ?? undefined;
    return audit.withContext(
      { ...requestContext(request, options), actor, organizationId, source: options.source },
      async () => handler(request, ...args),
    );
  };
}

type RouteHandler = (request: Request) => Promise<Response>;

/**
 * The route handlers for `app/api/audit/[...path]/route.ts`, every method
 * served by `audit.handler`, as Better Auth's `toNextJsHandler` does:
 *
 * ```ts
 * export const { GET, POST, PATCH, PUT, DELETE, OPTIONS } = toNextJsHandler(audit);
 * ```
 */
export function toNextJsHandler(target: FetchHandler): {
  GET: RouteHandler;
  POST: RouteHandler;
  PATCH: RouteHandler;
  PUT: RouteHandler;
  DELETE: RouteHandler;
  OPTIONS: RouteHandler;
} {
  const handler = fetchHandler(target);
  return { GET: handler, POST: handler, PATCH: handler, PUT: handler, DELETE: handler, OPTIONS: handler };
}
