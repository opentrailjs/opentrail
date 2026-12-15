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
export function withOpentrail<Args extends unknown[], R>(
  audit: ContextRunner,
  handler: (request: Request, ...args: Args) => R | Promise<R>,
  options: WithOpentrailOptions = {},
): (request: Request, ...args: Args) => Promise<R> {
  return async (request, ...args) => {
    const actor = (await options.getActor?.(request)) ?? undefined;
    const organizationId = (await options.getOrganizationId?.(request)) ?? undefined;
    return audit.withContext(
      { ...requestContext(request, options), actor, organizationId, source: options.source },
      async () => handler(request, ...args),
    );
  };
}
