import { AsyncLocalStorage } from "node:async_hooks";
import type { Actor, ActorInput, RequestContext, RequestContextInput } from "./types";

export interface ContextStore {
  get(): RequestContext | undefined;
  /** Runs `fn` with `ctx` merged into the current context, its ids as text. */
  run<T>(ctx: RequestContextInput, fn: () => T): T;
  /** Runs `fn` with `ctx` alone, ignoring the current context. */
  replace<T>(ctx: RequestContext, fn: () => T): T;
}

function defined<T extends object>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

/** Numeric ids, such as a serial or bigint primary key, are stored as text. */
export function asId<T>(value: T): T extends number | bigint ? string : T {
  return (typeof value === "number" || typeof value === "bigint" ? String(value) : value) as never;
}

/** The actor with its ids as text. */
export function toActor(actor: ActorInput): Actor {
  const { id, onBehalfOf, ...rest } = actor;
  return { ...rest, id: asId(id), ...(onBehalfOf !== undefined ? { onBehalfOf: asId(onBehalfOf) } : {}) };
}

function toContext(ctx: RequestContextInput): RequestContext {
  const { actor, organizationId, ...rest } = ctx;
  return { ...rest, actor: actor && toActor(actor), organizationId: asId(organizationId) };
}

/** Merges two contexts. Values in `inner` win; `undefined` values are ignored. */
export function mergeContext(outer: RequestContext | undefined, inner: RequestContext): RequestContext {
  return { ...(outer ?? {}), ...defined(inner) };
}

/**
 * Holds the actor, IP and request id for the length of a request.
 * Uses AsyncLocalStorage, which works in Node, Bun, Deno, Next.js and
 * Cloudflare Workers (with the `nodejs_als` or `nodejs_compat` flag).
 */
export function createContextStore(): ContextStore {
  const als = new AsyncLocalStorage<RequestContext>();
  return {
    get: () => als.getStore(),
    run: (ctx, fn) => als.run(mergeContext(als.getStore(), toContext(ctx)), fn),
    replace: (ctx, fn) => als.run(ctx, fn),
  };
}
