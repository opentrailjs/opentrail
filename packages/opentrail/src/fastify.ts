import type { FastifyPluginCallback, FastifyReply, FastifyRequest, preHandlerHookHandler } from "fastify";
import { type FetchHandler, fetchHandler, internalError, mountLogger } from "./fetch-handler";
import type { ContextRunner, HelperOptions } from "./integrations";
import { nodeBody, nodeToRequest, responseHeaders } from "./node";
import { nodeRequestContext } from "./node-request";
import type { ActorInput, Id } from "./types";

export type OpentrailFastifyOptions = HelperOptions<FastifyRequest>;

/**
 * A Fastify plugin that sets actor, IP, user agent and request id for every
 * event logged while a route handler runs. Register it before your routes.
 * `getActor` can read the user any auth hook sets: the app's, a plugin's, or
 * a route's own `preHandler`.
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
    /** Who each request is from, as far as its hooks have found out. */
    const found = new WeakMap<FastifyRequest, { actor?: ActorInput; organizationId?: Id }>();
    const identify: preHandlerHookHandler = (request, _reply, next) => {
      const run = async () => {
        const before = found.get(request);
        const who = {
          actor: before?.actor ?? (await options.getActor?.(request)) ?? undefined,
          organizationId: before?.organizationId ?? (await options.getOrganizationId?.(request)) ?? undefined,
        };
        found.set(request, who);
        // The second time, the hooks since found nothing more.
        if (before && who.actor === before.actor && who.organizationId === before.organizationId) return next();
        audit.withContext({ ...nodeRequestContext(request, options), ...who, source: options.source }, () => next());
      };
      run().catch((error: unknown) => next(error instanceof Error ? error : new Error(String(error))));
    };
    // First, so what the other hooks log has the request's context. Then last on each route: a plugin's
    // own hooks and a route's preHandler, such as an auth check, run after the app's.
    instance.addHook("preHandler", identify);
    instance.addHook("onRoute", (route) => {
      route.preHandler = [route.preHandler ?? [], identify].flat();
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

/**
 * A Fastify route handler that serves `audit.handler`, with the body Fastify
 * parsed. The reply goes through Fastify, so its hooks (CORS, say) still run.
 *
 * ```ts
 * app.all("/api/audit/*", toFastifyHandler(audit));
 * ```
 */
export function toFastifyHandler(
  target: FetchHandler,
): (request: FastifyRequest, reply: FastifyReply) => Promise<unknown> {
  const handle = fetchHandler(target);
  const logger = mountLogger(target);
  return async (request, reply) => {
    const controller = new AbortController();
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) controller.abort();
    });
    let response: Response;
    try {
      response = await handle(
        nodeToRequest(request.raw, controller.signal, { body: request.body, url: request.url, ip: request.ip }),
      );
    } catch (error) {
      logger.warn("[opentrail] The audit handler failed.", error);
      response = internalError();
    }
    reply.status(response.status);
    for (const [name, value] of responseHeaders(response)) reply.header(name, value);
    return reply.send(nodeBody(response));
  };
}
