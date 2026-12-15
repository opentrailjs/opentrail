import { cleanIp, headersContext, type RequestContextOptions } from "./request";
import type { RequestContext } from "./types";

/** The parts of a Node request (Express, Fastify, NestJS, `http`) the helpers read. */
export interface NodeLikeRequest {
  headers: Record<string, string | string[] | number | undefined>;
  /** The client IP worked out by the framework, which follows its trust proxy setting. */
  ip?: string;
  socket?: { remoteAddress?: string } | null;
}

/** Turns Node's header object into a standard `Headers`. */
export function nodeHeaders(raw: NodeLikeRequest["headers"]): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined || name.startsWith(":")) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      try {
        headers.append(name, String(item));
      } catch {
        // A header Headers won't accept (a bad name or value) is skipped, not fatal.
      }
    }
  }
  return headers;
}

/**
 * IP, user agent, request id and trace id for a Node request. The IP is the
 * framework's `req.ip` when it has one, so its trust proxy setting decides
 * whether forwarded headers count: they can be set by anyone otherwise.
 * Pass `clientIp` to read it from the headers instead.
 */
export function nodeRequestContext(
  req: NodeLikeRequest,
  opts?: RequestContextOptions,
): Pick<RequestContext, "ip" | "userAgent" | "requestId" | "traceId"> {
  const ctx = headersContext(nodeHeaders(req.headers), opts);
  if (opts?.clientIp) return ctx;
  delete ctx.ip;
  const ip = cleanIp(req.ip ?? req.socket?.remoteAddress);
  return ip ? { ip, ...ctx } : ctx;
}
