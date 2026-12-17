import { type NodeHeaders, nodeHeaders } from "./node-headers";
import { cleanIp, headersContext, type RequestContextOptions } from "./request";
import type { RequestContext } from "./types";

export { nodeHeaders } from "./node-headers";

/** The parts of a Node request (Express, Fastify, NestJS, `http`) the helpers read. */
export interface NodeLikeRequest {
  headers: NodeHeaders;
  /** The client IP worked out by the framework, which follows its trust proxy setting. */
  ip?: string;
  socket?: { remoteAddress?: string } | null;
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
