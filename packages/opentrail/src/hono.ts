import type { ContextRunner, HelperOptions } from "./integrations";
import { requestContext } from "./request";

/** The parts of a Hono context the middleware reads. */
export interface HonoLikeContext {
  req: { raw: Request };
}

export type OpentrailHonoOptions<C extends HonoLikeContext = HonoLikeContext> = HelperOptions<C>;

/**
 * Hono middleware that sets actor, IP, user agent and request id for every
 * event logged while the request runs.
 *
 * ```ts
 * app.use(opentrailHono(audit, { getActor: (c) => c.get("user") && { type: "user", id: c.get("user").id } }));
 * ```
 */
export function opentrailHono<C extends HonoLikeContext>(
  audit: ContextRunner,
  options: OpentrailHonoOptions<C> = {},
): (c: C, next: () => Promise<void>) => Promise<void> {
  return async (c, next) => {
    const actor = (await options.getActor?.(c)) ?? undefined;
    const organizationId = (await options.getOrganizationId?.(c)) ?? undefined;
    await audit.withContext(
      { ...requestContext(c.req.raw, options), actor, organizationId, source: options.source },
      () => next(),
    );
  };
}
