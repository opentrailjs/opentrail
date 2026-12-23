import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { setBridgedIp } from "./client-ip";
import { APIError, BASE_ERROR_CODES } from "./error-codes";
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

/** Most bytes read from a request's body, unless `bodyLimit` says otherwise: 1 MB, as in Fastify. */
const BODY_LIMIT = 1024 * 1024;

/**
 * The request's body, read from Node only when someone reads it. A caller the
 * handler refuses then costs no memory, whatever they send. Past `limit`
 * bytes, reading fails with a 413.
 */
function limitedBody(req: IncomingMessage, limit: number): ReadableStream<Uint8Array> {
  let chunks: AsyncIterator<Buffer | string> | undefined;
  let read = 0;
  /** Lets Node throw away what is left, so the connection can take the next request. */
  const discard = async () => {
    await chunks?.return?.();
    req.resume();
  };
  return new ReadableStream(
    {
      async pull(controller) {
        try {
          if (Number(req.headers["content-length"]) > limit) {
            throw new APIError("PAYLOAD_TOO_LARGE", BASE_ERROR_CODES.PAYLOAD_TOO_LARGE);
          }
          chunks ??= req.iterator({ destroyOnReturn: false });
          const next = await chunks.next();
          if (next.done) return controller.close();
          const chunk = typeof next.value === "string" ? Buffer.from(next.value) : next.value;
          read += chunk.byteLength;
          if (read > limit) throw new APIError("PAYLOAD_TOO_LARGE", BASE_ERROR_CODES.PAYLOAD_TOO_LARGE);
          controller.enqueue(new Uint8Array(chunk));
        } catch (error) {
          await discard();
          throw error;
        }
      },
      cancel: discard,
    },
    { highWaterMark: 0 },
  );
}

/**
 * A standard `Request` for a Node request. The body is read from the stream,
 * or, when a framework has read it already, taken from `parsed`.
 */
export function nodeToRequest(
  req: NodeHandlerRequest,
  signal: AbortSignal,
  parsed: { body?: unknown; url?: string; ip?: string } = { body: req.body, url: req.originalUrl },
  bodyLimit: number = BODY_LIMIT,
): Request {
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
      const { "content-length": length = "0", "transfer-encoding": encoding } = req.headers;
      if (encoding !== undefined || length !== "0") body = limitedBody(req, bodyLimit);
    }
  }
  // A body that is a stream needs `duplex`, which TypeScript's types don't have.
  const init: RequestInit & { duplex: "half" } = { method, headers, body, signal, duplex: "half" };
  const request = new Request(url, init);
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
 *
 * A body no framework parsed is read when a plugin endpoint reads it, up to
 * `bodyLimit` bytes, 1 MB by default. A larger one gets 413.
 */
export function toNodeHandler(
  target: FetchHandler,
  options: { bodyLimit?: number } = {},
): (req: NodeHandlerRequest, res: ServerResponse) => Promise<void> {
  const handle = fetchHandler(target);
  const logger = mountLogger(target);
  return async (req, res) => {
    const controller = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) controller.abort();
    });
    let response: Response;
    try {
      response = await handle(nodeToRequest(req, controller.signal, undefined, options.bodyLimit));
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
