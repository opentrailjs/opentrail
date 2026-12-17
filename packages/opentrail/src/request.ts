import { bridgedIp } from "./client-ip";
import { OpentrailError } from "./errors";
import { generateTraceId, parseTraceparent } from "./propagation";
import type { RequestContext } from "./types";

/**
 * Where to read the client IP. Forwarded headers can be set by anyone, so
 * only the entries your own proxies add can be trusted.
 * - `{ header, hops }`: the entry `hops` from the right of a comma-separated
 *   header. The default, `x-forwarded-for` and 1, is the address the proxy in
 *   front of the app saw; use 2 behind two proxies you run, or
 *   `{ header: "cf-connecting-ip" }` behind Cloudflare.
 * - A function that reads it from the headers.
 *
 * Without `header`, `x-real-ip` is read when there is no `x-forwarded-for`.
 */
export type ClientIp = { header?: string; hops?: number } | ((headers: Headers) => string | null | undefined);

/** Options for `requestContext` and `headersContext`. */
export interface RequestContextOptions {
  clientIp?: ClientIp | undefined;
}

type FromHeaders = Pick<RequestContext, "ip" | "userAgent" | "requestId" | "traceId">;

/**
 * Reads IP, user agent, request id and trace id from a standard `Request`.
 * The trace id comes from a W3C `traceparent` header when there is one, so
 * events line up with OpenTelemetry traces; otherwise a new one is made.
 */
export function requestContext(request: Request, opts?: RequestContextOptions): FromHeaders {
  const ctx = headersContext(request.headers, opts);
  if (opts?.clientIp) return ctx;
  // A request toNodeHandler or toFastifyHandler made: the server knows the address.
  const ip = cleanIp(bridgedIp(request));
  if (ip) ctx.ip = ip;
  return ctx;
}

/** Like `requestContext`, for code that only has the headers, such as a Better Auth hook. */
export function headersContext(h: Headers, opts?: RequestContextOptions): FromHeaders {
  // Up to 128 printable ASCII characters; anything else gets a new id.
  const id = h.get("x-request-id");
  const out: FromHeaders = {
    requestId: id && /^[\x21-\x7e]{1,128}$/.test(id) ? id : crypto.randomUUID(),
    traceId: parseTraceparent(h.get("traceparent")) ?? generateTraceId(),
  };
  const ip = readClientIp(h, opts?.clientIp);
  if (ip) out.ip = ip;
  const ua = h.get("user-agent");
  if (ua) out.userAgent = ua.slice(0, 512);
  return out;
}

/** The client IP in the headers, read as `clientIp` says. */
export function readClientIp(h: Headers, how: ClientIp | undefined): string | undefined {
  if (typeof how === "function") return cleanIp(how(h));
  const hops = how?.hops ?? 1;
  if (!Number.isInteger(hops) || hops < 1) throw new OpentrailError("CONFIG", "clientIp.hops must be 1 or more.");
  const value = h.get(how?.header ?? "x-forwarded-for");
  if (value === null) return how?.header === undefined ? cleanIp(h.get("x-real-ip")) : undefined;
  const list = value.split(",");
  return cleanIp(list[list.length - hops]);
}

function isV4(ip: string): boolean {
  return (
    /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
      .exec(ip)
      ?.slice(1)
      .every((o) => Number(o) <= 255) ?? false
  );
}

/** The 8 groups of an IPv6 address; an IPv4 tail counts as two. */
function expandIPv6(ip: string): number[] | undefined {
  const parts = ip.split("::");
  if (parts.length > 2) return undefined;
  const a = parts[0] ? parts[0].split(":") : [];
  const b = parts[1] ? parts[1].split(":") : [];
  const last = parts.length === 2 ? b : a;
  if (last.at(-1)?.includes(".")) {
    if (!isV4(last.at(-1) as string)) return undefined;
    last.splice(-1, 1, "0", "0");
  }
  const missing = 8 - a.length - b.length;
  if (parts.length === 2 ? missing < 1 : missing !== 0) return undefined;
  const groups = [...a, ...Array<string>(missing).fill("0"), ...b];
  return groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g)) ? groups.map((g) => Number.parseInt(g, 16)) : undefined;
}

/** The IPv4 or IPv6 address in `value`, without brackets, port or zone, or `undefined`. */
export function cleanIp(value: string | null | undefined): string | undefined {
  let ip = value?.trim() ?? "";
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(ip);
  if (bracketed) ip = bracketed[1] as string;
  else if (/^[\d.]+:\d+$/.test(ip)) ip = ip.slice(0, ip.indexOf(":"));
  ip = ip.split("%")[0] as string;
  return isV4(ip) || expandIPv6(ip) ? ip : undefined;
}

/** The bytes of an IP address; an IPv4 address written as IPv6 (`::ffff:10.0.0.2`) gives its 4 bytes. */
export function ipBytes(value: string): number[] | undefined {
  const ip = cleanIp(value);
  if (!ip) return undefined;
  if (isV4(ip)) return ip.split(".").map(Number);
  // expandIPv6 only checks a dotted tail, so read it here.
  const tail = /:(\d+\.\d+\.\d+\.\d+)$/.exec(ip)?.[1];
  const groups = expandIPv6(tail ? `${ip.slice(0, -tail.length)}0:0` : ip) as number[];
  if (tail) {
    const [a = 0, b = 0, c = 0, d = 0] = tail.split(".").map(Number);
    groups[6] = (a << 8) | b;
    groups[7] = (c << 8) | d;
  }
  const bytes = groups.flatMap((g) => [g >> 8, g & 255]);
  return bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 255 && bytes[11] === 255 ? bytes.slice(12) : bytes;
}

/** An address or a CIDR range (`10.0.0.0/8`, `2001:db8::/32`), or `undefined` when it is neither. */
export function ipRange(value: string): { bytes: number[]; prefix: number } | undefined {
  const [address = "", bits, extra] = value.trim().split("/");
  const bytes = extra === undefined ? ipBytes(address) : undefined;
  if (!bytes) return undefined;
  if (bits === undefined) return { bytes, prefix: bytes.length * 8 };
  const prefix = Number(bits);
  return /^\d+$/.test(bits) && prefix <= bytes.length * 8 ? { bytes, prefix } : undefined;
}

/** Whether the address `ip` (from `ipBytes`) is inside `range` (from `ipRange`). */
export function inIpRange(ip: number[], range: { bytes: number[]; prefix: number }): boolean {
  if (ip.length !== range.bytes.length) return false;
  for (let i = 0, left = range.prefix; left > 0; i++, left -= 8) {
    const mask = left >= 8 ? 255 : (255 << (8 - left)) & 255;
    if (((ip[i] as number) & mask) !== ((range.bytes[i] as number) & mask)) return false;
  }
  return true;
}

/**
 * Drops the last part of an IP address: the last octet of IPv4
 * (`203.0.113.7` becomes `203.0.113.0`) and all but the first 48 bits of
 * IPv6. Gives `undefined` for a value that is not an IP address.
 */
export function truncateIp(value: string): string | undefined {
  const ip = cleanIp(value);
  if (!ip) return undefined;
  const v4 = /^(.*?)(\d+\.\d+\.\d+)\.\d+$/.exec(ip);
  if (v4) return `${v4[1]}${v4[2]}.0`;
  return `${(expandIPv6(ip) as number[])
    .slice(0, 3)
    .map((g) => g.toString(16))
    .join(":")}::`;
}
