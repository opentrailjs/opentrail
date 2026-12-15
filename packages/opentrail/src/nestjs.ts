import { Observable } from "rxjs";
import type { ContextRunner, HelperOptions } from "./integrations";
import { type NodeLikeRequest, nodeRequestContext } from "./node-request";

export type { NodeLikeRequest } from "./node-request";

/**
 * Options for the interceptor. `Req` is your platform's request type, such as
 * Express's `Request`; Nest itself types the request as `any`.
 */
// biome-ignore lint/suspicious/noExplicitAny: matches Nest's own getRequest() type.
export type OpentrailNestOptions<Req = any> = HelperOptions<Req>;

/** The parts of Nest's ExecutionContext the interceptor reads. */
export interface ExecutionContextLike {
  getType(): string;
  switchToHttp(): { getRequest<T = unknown>(): T };
}

/** The part of Nest's CallHandler the interceptor uses. */
export interface CallHandlerLike<T = unknown> {
  handle(): Observable<T>;
}

/**
 * A NestJS interceptor that sets actor, IP, user agent and request id for
 * every event logged while a controller method runs. Interceptors run after
 * guards, so `getActor` can read the user your auth guard put on the request.
 *
 * ```ts
 * app.useGlobalInterceptors(
 *   new OpentrailInterceptor(audit, { getActor: (req) => req.user && { type: "user", id: req.user.id } }),
 * );
 * ```
 *
 * Works with the Express and Fastify platforms. Calls that aren't HTTP, such
 * as microservice messages, pass through unchanged.
 */
// biome-ignore lint/suspicious/noExplicitAny: matches Nest's own getRequest() type.
export class OpentrailInterceptor<Req = any> {
  constructor(
    private readonly audit: ContextRunner,
    private readonly options: OpentrailNestOptions<Req> = {},
  ) {}

  intercept<T>(context: ExecutionContextLike, next: CallHandlerLike<T>): Observable<T> {
    if (context.getType() !== "http") return next.handle();
    const request = context.switchToHttp().getRequest<Req>();
    const { audit, options } = this;
    return new Observable<T>((subscriber) => {
      let closed = false;
      let inner: { unsubscribe(): void } | undefined;
      const run = async () => {
        const actor = (await options.getActor?.(request)) ?? undefined;
        const organizationId = (await options.getOrganizationId?.(request)) ?? undefined;
        if (closed) return;
        // Subscribing inside withContext runs the controller method in this context.
        audit.withContext(
          { ...nodeRequestContext(request as NodeLikeRequest, options), actor, organizationId, source: options.source },
          () => {
            inner = next.handle().subscribe(subscriber);
          },
        );
      };
      run().catch((error: unknown) => subscriber.error(error));
      return () => {
        closed = true;
        inner?.unsubscribe();
      };
    });
  }
}
