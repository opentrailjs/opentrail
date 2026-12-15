import type { FastifyPluginCallback, FastifyRequest } from "fastify";
import type { ContextRunner, HelperOptions } from "./integrations";
import { nodeRequestContext } from "./node-request";

export type OpentrailFastifyOptions = HelperOptions<FastifyRequest>;

/**
 * A Fastify plugin that sets actor, IP, user agent and request id for every
 * event logged while a route handler runs. Register it after your auth hooks,
 * so `getActor` can read the signed-in user.
 *
 * ```ts
 * await app.register(opentrailFastify(audit, { getActor: (req) => req.user && { type: "user", id: req.user.id } }));
 * ```
 *
 * It applies to every route in the app, not only to routes in the same
 * plugin. The IP is `request.ip`, so set Fastify's `trustProxy` behind a proxy.
 */
export function opentrailFastify(audit: ContextRunner, options: OpentrailFastifyOptions = {}): FastifyPluginCallback {
  const plugin: FastifyPluginCallback = (instance, _opts, done) => {
    instance.addHook("preHandler", (request, _reply, next) => {
      const run = async () => {
        const actor = (await options.getActor?.(request)) ?? undefined;
        const organizationId = (await options.getOrganizationId?.(request)) ?? undefined;
        audit.withContext(
          { ...nodeRequestContext(request, options), actor, organizationId, source: options.source },
          () => next(),
        );
      };
      run().catch((error: unknown) => next(error instanceof Error ? error : new Error(String(error))));
    });
    done();
  };
  // Like fastify-plugin: the hook applies to the whole app, not a child scope.
  Object.assign(plugin, {
    [Symbol.for("skip-override")]: true,
    [Symbol.for("fastify.display-name")]: "opentrail",
  });
  return plugin;
}
