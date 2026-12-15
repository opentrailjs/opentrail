import type { ContextRunner, HelperOptions, MaybePromise } from "./integrations";
import { type NodeLikeRequest, nodeRequestContext } from "./node-request";
import { headersContext, type RequestContextOptions, requestContext } from "./request";
import type { RequestContext } from "./types";

export interface OpentrailTrpcOptions<Ctx> extends HelperOptions<Ctx> {
  /**
   * The request behind this call, to read IP, user agent and request id from.
   * A standard `Request` (fetch adapter, Next.js) or a Node request
   * (standalone, Express, Fastify). Default: `ctx.req`, or `ctx.request`.
   */
  getRequest?: (ctx: Ctx) => MaybePromise<Request | NodeLikeRequest | undefined | null>;
}

function fromRequest(
  request: Request | NodeLikeRequest | undefined | null,
  opts: RequestContextOptions,
): RequestContext {
  if (!request) return {};
  if (typeof Request !== "undefined" && request instanceof Request) return requestContext(request, opts);
  const headers = (request as { headers?: unknown }).headers;
  if (typeof Headers !== "undefined" && headers instanceof Headers) return headersContext(headers, opts);
  if (headers && typeof headers === "object") return nodeRequestContext(request as NodeLikeRequest, opts);
  return {};
}

function defaultRequest(ctx: unknown): Request | NodeLikeRequest | undefined {
  if (!ctx || typeof ctx !== "object") return undefined;
  const c = ctx as { req?: unknown; request?: unknown };
  const candidate = c.req ?? c.request;
  return candidate && typeof candidate === "object" && "headers" in candidate
    ? (candidate as Request | NodeLikeRequest)
    : undefined;
}

/**
 * tRPC middleware that sets actor, IP, user agent and request id for every
 * event logged while a procedure runs.
 *
 * ```ts
 * const audited = t.procedure.use(
 *   opentrailTrpc(audit, { getActor: (ctx) => ctx.user && { type: "user", id: ctx.user.id } }),
 * );
 * ```
 */
export function opentrailTrpc<Ctx>(
  audit: ContextRunner,
  options: OpentrailTrpcOptions<Ctx> = {},
): <R>(opts: { ctx: Ctx; next: () => Promise<R> }) => Promise<R> {
  return async ({ ctx, next }) => {
    const request = options.getRequest ? await options.getRequest(ctx) : defaultRequest(ctx);
    const actor = (await options.getActor?.(ctx)) ?? undefined;
    const organizationId = (await options.getOrganizationId?.(ctx)) ?? undefined;
    return audit.withContext({ ...fromRequest(request, options), actor, organizationId, source: options.source }, () =>
      next(),
    );
  };
}
