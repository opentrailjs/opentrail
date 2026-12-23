import type { ContextResult } from "./opentrail";
import type { ClientIp } from "./request";
import type { ActorInput, Id, RequestContextInput } from "./types";

/** The part of an audit instance the framework helpers need. */
export interface ContextRunner {
  withContext<T>(ctx: RequestContextInput, fn: () => T): ContextResult<T>;
}

export type MaybePromise<T> = T | Promise<T>;

export interface HelperOptions<In> {
  /** Returns the signed-in actor for this request, if any. */
  getActor?: (input: In) => MaybePromise<ActorInput | undefined | null>;
  /** Returns the tenant for this request, if any. */
  getOrganizationId?: (input: In) => MaybePromise<Id | undefined | null>;
  /** Tag for where events came from, e.g. `"api"` or `"web"`. */
  source?: string;
  /**
   * Where to read the client IP from the headers, e.g. `{ hops: 2 }` behind two
   * proxies or `{ header: "cf-connecting-ip" }` behind Cloudflare. Express,
   * Fastify and NestJS use `req.ip` (their trust proxy setting) unless this is set.
   */
  clientIp?: ClientIp;
}
