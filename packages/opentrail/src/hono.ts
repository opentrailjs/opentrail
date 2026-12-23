import { bridgedIp, setBridgedIp } from "./client-ip";
import type { ContextRunner, HelperOptions } from "./integrations";
import { cleanIp, requestContext } from "./request";

/** The parts of a Hono context the middleware reads. */
export interface HonoLikeContext {
  req: { raw: Request };
}

export type OpentrailHonoOptions<C extends HonoLikeContext = HonoLikeContext> = HelperOptions<C>;

/**
 * The address the server sees the request come from, read where Hono's own `getConnInfo` reads it on Node, Bun
 * and Deno. `env` holds the app's bindings on Cloudflare Workers, so only an address is taken from it.
 */
function connectionIp(c: HonoLikeContext): string | undefined {
  type Server = {
    incoming?: { socket?: { remoteAddress?: unknown } };
    requestIP?: (r: Request) => { address?: unknown };
  };
  const env = (c as { env?: Server & { server?: Server; remoteAddr?: { hostname?: unknown } } }).env;
  const server = env?.server ?? env;
  const ip =
    server?.incoming?.socket?.remoteAddress ??
    env?.remoteAddr?.hostname ??
    ("Bun" in globalThis ? server?.requestIP?.(c.req.raw)?.address : undefined);
  return typeof ip === "string" ? cleanIp(ip) : undefined;
}

/**
 * Hono middleware that sets actor, IP, user agent and request id for every
 * event logged while the request runs.
 *
 * ```ts
 * app.use(opentrailHono(audit, { getActor: (c) => c.get("user") && { type: "user", id: c.get("user").id } }));
 * ```
 *
 * `c` is untyped by default, as in Hono's `createMiddleware`. Pass your app's
 * context to type it: `opentrailHono<Context<Env>>(audit, { … })`.
 */
// biome-ignore lint/suspicious/noExplicitAny: Hono can't infer the app's Env here; without a default, c would have no get().
export function opentrailHono<C extends HonoLikeContext = any>(
  audit: ContextRunner,
  options: OpentrailHonoOptions<C> = {},
): (c: C, next: () => Promise<void>) => Promise<void> {
  return async (c, next) => {
    const actor = (await options.getActor?.(c)) ?? undefined;
    const organizationId = (await options.getOrganizationId?.(c)) ?? undefined;
    const seen = requestContext(c.req.raw, options);
    if (!seen.ip) {
      const ip = connectionIp(c);
      if (ip) seen.ip = ip;
      // For the feed's rate limit, which only gets the request.
      if (!bridgedIp(c.req.raw)) setBridgedIp(c.req.raw, ip);
    }
    await audit.withContext({ ...seen, actor, organizationId, source: options.source }, () => next());
  };
}
