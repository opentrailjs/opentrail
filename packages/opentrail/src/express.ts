import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { ContextRunner, HelperOptions } from "./integrations";
import { nodeRequestContext } from "./node-request";

export type OpentrailExpressOptions = HelperOptions<Request>;

/**
 * Express middleware that sets actor, IP, user agent and request id for every
 * event logged while the request runs. Add it after your auth middleware, so
 * `getActor` can read the signed-in user.
 *
 * ```ts
 * app.use(opentrailExpress(audit, { getActor: (req) => req.user && { type: "user", id: req.user.id } }));
 * ```
 *
 * The IP is `req.ip`, so set Express's `trust proxy` when the app runs behind one.
 */
export function opentrailExpress(audit: ContextRunner, options: OpentrailExpressOptions = {}): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const run = async () => {
      const actor = (await options.getActor?.(req)) ?? undefined;
      const organizationId = (await options.getOrganizationId?.(req)) ?? undefined;
      audit.withContext({ ...nodeRequestContext(req, options), actor, organizationId, source: options.source }, () =>
        next(),
      );
    };
    run().catch(next);
  };
}
