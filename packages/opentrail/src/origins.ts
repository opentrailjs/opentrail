import { OpentrailError } from "./errors";

/**
 * Origins whose pages may send `POST` requests with cookies to the handler,
 * and read its answers from another site:
 * - `"https://admin.example.com"`: that origin;
 * - `"*.example.com"`: any subdomain, on any protocol;
 * - `"https://*.example.com"`: any subdomain, on https only.
 *
 * Or a function of the request that returns them. The handler's own origin
 * is always trusted.
 */
export type TrustedOrigins = readonly string[] | ((request: Request) => readonly string[] | Promise<readonly string[]>);

const SCHEME = /^[a-z][a-z0-9+.-]*$/i;
const HOST = /^[a-z0-9*.:[\]-]+$/i;

function badOrigin(pattern: unknown, why: string): OpentrailError {
  return new OpentrailError("CONFIG", `trustedOrigins has ${JSON.stringify(pattern)}: ${why}`);
}

/** Checks `trustedOrigins` when `opentrail()` starts. */
export function checkTrustedOrigins(value: unknown): void {
  if (value === undefined || typeof value === "function") return;
  if (!Array.isArray(value)) {
    throw new OpentrailError(
      "CONFIG",
      'trustedOrigins must be a list of origins, such as ["https://admin.example.com"], or a function of the request.',
    );
  }
  for (const pattern of value) checkPattern(pattern);
}

function checkPattern(pattern: unknown): void {
  if (typeof pattern !== "string" || pattern.trim() === "")
    throw badOrigin(pattern, "an origin must be a non-empty string.");
  const at = pattern.indexOf("://");
  const scheme = at >= 0 ? pattern.slice(0, at) : undefined;
  const host = at >= 0 ? pattern.slice(at + 3) : pattern;
  if (scheme !== undefined && !SCHEME.test(scheme)) throw badOrigin(pattern, "the protocol isn't valid.");
  if (!HOST.test(host)) {
    throw badOrigin(pattern, 'an origin is a protocol and a host, such as "https://admin.example.com", with no path.');
  }
  if (host.replace(/\*\.?/g, "") === "") {
    throw badOrigin(pattern, "it trusts every origin. Set disableCSRFCheck to turn the check off instead.");
  }
}

/** A pattern's host part as a regular expression: `*` is one or more labels. */
function hostPattern(host: string): RegExp {
  const parts = host
    .toLowerCase()
    .split("*")
    .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join("[^/:@]+")}$`);
}

function matches(origin: URL, pattern: string): boolean {
  const at = pattern.indexOf("://");
  if (at >= 0 && `${pattern.slice(0, at).toLowerCase()}:` !== origin.protocol) return false;
  return hostPattern(at >= 0 ? pattern.slice(at + 3) : pattern).test(origin.host.toLowerCase());
}

/** The origin an `Origin` or `Referer` header names, or `undefined` for `"null"` and nonsense. */
function originOf(value: string | null): URL | undefined {
  if (value === null || value === "null") return undefined;
  try {
    const url = new URL(value);
    return url.origin === "null" ? undefined : new URL(url.origin);
  } catch {
    return undefined;
  }
}

function refused(code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status: 403 });
}

/** Headers a page on another trusted origin may read from an answer. */
const EXPOSED = "opentrail-next-cursor, content-disposition, retry-after, x-retry-after";

export interface OriginGuard {
  /** The other origin a page may read this answer from, when it is trusted. */
  corsOrigin(request: Request): Promise<string | undefined>;
  /**
   * The CSRF check, as Better Auth's: a request that changes something and
   * carries cookies must come from a trusted origin. `undefined` lets it through.
   */
  check(request: Request): Promise<Response | undefined>;
}

export function createOriginGuard(trusted: TrustedOrigins | undefined, disableCSRFCheck: boolean): OriginGuard {
  async function isTrusted(origin: URL, request: Request): Promise<boolean> {
    // The handler's own origin. The protocol is left out: behind a proxy that ends TLS,
    // the request's URL can say http while the page is on https.
    if (origin.host.toLowerCase() === new URL(request.url).host.toLowerCase()) return true;
    const list = typeof trusted === "function" ? await trusted(request) : (trusted ?? []);
    return list.some((pattern) => typeof pattern === "string" && matches(origin, pattern));
  }

  return {
    async corsOrigin(request) {
      const origin = originOf(request.headers.get("origin"));
      if (!origin || origin.host.toLowerCase() === new URL(request.url).host.toLowerCase()) return undefined;
      return (await isTrusted(origin, request)) ? origin.origin : undefined;
    },

    async check(request) {
      const method = request.method.toUpperCase();
      if (disableCSRFCheck || method === "GET" || method === "HEAD" || method === "OPTIONS") return undefined;
      // Without cookies, the browser can't be acting for a signed-in person: a server or a script is.
      if (!request.headers.has("cookie")) return undefined;
      // Set by the browser, and no page can set it.
      if (request.headers.get("sec-fetch-site") === "same-origin") return undefined;
      const header = request.headers.get("origin") ?? request.headers.get("referer");
      const origin = originOf(header);
      if (!origin) {
        return refused("MISSING_OR_NULL_ORIGIN", "A request with cookies needs an Origin or Referer header.");
      }
      if (await isTrusted(origin, request)) return undefined;
      return refused("INVALID_ORIGIN", `Requests from ${origin.origin} aren't trusted. Add it to trustedOrigins.`);
    },
  };
}

/** The answer to `OPTIONS`: CORS headers for a trusted origin, and none otherwise. */
export function preflight(request: Request, corsOrigin: string | undefined): Response {
  const headers = new Headers({ allow: "GET, POST, OPTIONS", vary: "Origin" });
  if (corsOrigin) {
    const asked = request.headers.get("access-control-request-headers");
    const names = (asked ?? "content-type")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter((h) => /^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(h));
    headers.set("access-control-allow-methods", "GET, POST");
    headers.set("access-control-allow-headers", names.join(", ") || "content-type");
    headers.set("access-control-max-age", "600");
  }
  return new Response(null, { status: 204, headers });
}

/** An answer a page on `origin` may read, with cookies. */
export function withCors(response: Response, origin: string): Response {
  let out = response;
  const set = (r: Response) => {
    r.headers.set("access-control-allow-origin", origin);
    r.headers.set("access-control-allow-credentials", "true");
    if (r.status !== 204) r.headers.set("access-control-expose-headers", EXPOSED);
    const vary = r.headers.get("vary");
    if (!vary?.split(",").some((v) => v.trim().toLowerCase() === "origin")) {
      r.headers.set("vary", vary ? `${vary}, Origin` : "Origin");
    }
  };
  try {
    set(out);
  } catch {
    // Headers of a Response from fetch() can't change: copy it.
    out = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    set(out);
  }
  return out;
}
