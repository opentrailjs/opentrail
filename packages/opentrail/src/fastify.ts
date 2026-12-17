import type { FastifyPluginCallback, FastifyReply, FastifyRequest } from "fastify";
import { type FetchHandler, fetchHandler, internalError, mountLogger } from "./fetch-handler";
import type { ContextRunner, HelperOptions } from "./integrations";
import { nodeBody, nodeToRequest, responseHeaders } from "./node";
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
        await nodeToRequest(request.raw, controller.signal, { body: request.body, url: request.url, ip: request.ip }),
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
