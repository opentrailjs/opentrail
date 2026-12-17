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
