import { AsyncLocalStorage } from "node:async_hooks";
import type { RequestContext } from "./types";

export interface ContextStore {
  get(): RequestContext | undefined;
  /** Runs `fn` with `ctx` merged into the current context. */
  run<T>(ctx: RequestContext, fn: () => T): T;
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
    run: (ctx, fn) => als.run(mergeContext(als.getStore(), ctx), fn),
    replace: (ctx, fn) => als.run(ctx, fn),
  };
}
