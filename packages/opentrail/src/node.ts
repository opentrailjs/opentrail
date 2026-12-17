import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { setBridgedIp } from "./client-ip";
import { type FetchHandler, fetchHandler, internalError, mountLogger } from "./fetch-handler";
import { nodeHeaders } from "./node-headers";

export type { FetchHandler } from "./fetch-handler";

/**
 * A Node request, as `node:http`, Express and NestJS give it. `body` is the
 * body a framework already parsed, such as Express's `express.json()`.
 */
export type NodeHandlerRequest = IncomingMessage & { body?: unknown; originalUrl?: string };

/** The path and query of a Node request, never another host. */
function pathOf(raw: string): string {
  if (raw.startsWith("/")) return raw;
  try {
    // The absolute form a proxy can send: "http://host/path".
    const url = new URL(raw);
    return `${url.pathname}${url.search}`;
  } catch {
    return "/";
  }
}

/** The body a framework parsed, sent on as the bytes it came from as near as can be. */
function parsedBody(body: unknown, headers: Headers): BodyInit | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string" || body instanceof Uint8Array) return body as BodyInit;
  const type = headers.get("content-type") ?? "";
  if (type.includes("application/x-www-form-urlencoded") && typeof body === "object") {
    return new URLSearchParams(body as Record<string, string>);
  }
  if (!type.includes("json")) headers.set("content-type", "application/json");
  return JSON.stringify(body);
}

/**
 * A standard `Request` for a Node request. The body is read from the stream,
 * or, when a framework has read it already, taken from `parsed`.
 */
export async function nodeToRequest(
  req: NodeHandlerRequest,
  signal: AbortSignal,
  parsed: { body?: unknown; url?: string; ip?: string } = { body: req.body, url: req.originalUrl },
): Promise<Request> {
  const headers = nodeHeaders(req.headers);
  const protocol = (req.socket as { encrypted?: boolean } | null)?.encrypted ? "https" : "http";
  const path = pathOf(parsed.url ?? req.url ?? "/");
  let url: URL;
  try {
    url = new URL(`${protocol}://${headers.get("host") ?? "localhost"}${path}`);
  } catch {
    url = new URL(`${protocol}://localhost${path}`);
  }
  const method = (req.method ?? "GET").toUpperCase();
  let body: BodyInit | undefined;
  if (method !== "GET" && method !== "HEAD") {
    if (req.readableEnded || !req.readable) {
      body = parsedBody(parsed.body, headers);
      headers.delete("content-length");
      headers.delete("transfer-encoding");
    } else {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      if (chunks.length > 0) body = new Uint8Array(Buffer.concat(chunks));
    }
  }
  const request = new Request(url, { method, headers, body, signal });
  // The address the server knows: Express's req.ip follows its trust proxy setting.
  setBridgedIp(request, parsed.ip ?? (req as { ip?: string }).ip ?? req.socket?.remoteAddress);
  return request;
}

/** Status and headers for a Node response, every `Set-Cookie` kept apart. */
export function responseHeaders(response: Response): [string, string | string[]][] {
  const out: [string, string | string[]][] = [];
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") out.push([name, value]);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) out.push(["set-cookie", cookies]);
  return out;
}

/** A response's body as a Node stream, or `null` without one. */
export function nodeBody(response: Response): Readable | null {
  return response.body ? Readable.fromWeb(response.body as unknown as NodeReadableStream) : null;
}

/**
 * Serves `audit.handler` from Node's `http` server, Express or NestJS. A
 * body the framework parsed is passed on, so it can go after `express.json()`.
 *
 * ```ts
 * app.all("/api/audit/*splat", toNodeHandler(audit)); // Express 5 ("/api/audit/*" in Express 4)
 * app.use("/api/audit", toNodeHandler(audit)); // NestJS, in main.ts
 * ```
 *
 * When the client goes away, the request's `signal` aborts, so a long export stops.
 */
export function toNodeHandler(target: FetchHandler): (req: NodeHandlerRequest, res: ServerResponse) => Promise<void> {
  const handle = fetchHandler(target);
  const logger = mountLogger(target);
  return async (req, res) => {
    const controller = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) controller.abort();
    });
    let response: Response;
    try {
      response = await handle(await nodeToRequest(req, controller.signal));
    } catch (error) {
      logger.warn("[opentrail] The audit handler failed.", error);
      response = internalError();
    }
    if (res.headersSent) {
      res.end();
      return;
    }
    res.statusCode = response.status;
    for (const [name, value] of responseHeaders(response)) res.setHeader(name, value);
    const body = req.method === "HEAD" ? null : nodeBody(response);
    if (!body) {
      await response.body?.cancel();
      res.end();
      return;
    }
    try {
      await pipeline(body, res);
    } catch {
      // The client went away mid-response; the signal has told the handler.
    }
  };
}
