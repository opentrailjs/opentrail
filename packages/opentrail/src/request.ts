import { generateTraceId, parseTraceparent } from "./propagation";
import type { RequestContext } from "./types";

function firstForwarded(value: string | null): string | undefined {
  const first = value?.split(",")[0]?.trim();
  return first ? first : undefined;
}

type FromHeaders = Pick<RequestContext, "ip" | "userAgent" | "requestId" | "traceId">;

/**
 * Reads IP, user agent, request id and trace id from a standard `Request`.
 * The trace id comes from a W3C `traceparent` header when there is one, so
 * events line up with OpenTelemetry traces; otherwise a new one is made.
 * Forwarded headers can be set by anyone unless a trusted proxy overwrites
 * them, so only rely on the IP behind a proxy you control.
 */
export function requestContext(request: Request): FromHeaders {
  return headersContext(request.headers);
}

/** Like `requestContext`, for code that only has the headers, such as a Better Auth hook. */
export function headersContext(h: Headers): FromHeaders {
  const ip = h.get("cf-connecting-ip") ?? h.get("x-real-ip") ?? firstForwarded(h.get("x-forwarded-for")) ?? undefined;
  const out: FromHeaders = {
    requestId: h.get("x-request-id") ?? crypto.randomUUID(),
    traceId: parseTraceparent(h.get("traceparent")) ?? generateTraceId(),
  };
  if (ip) out.ip = ip;
  const ua = h.get("user-agent");
  if (ua) out.userAgent = ua;
  return out;
}

function expandIPv6(ip: string): number[] | undefined {
  const [head = "", tail] = ip.split("::");
  if (ip.split("::").length > 2) return undefined;
  const parse = (part: string) => (part ? part.split(":") : []);
  const a = parse(head);
  const b = tail === undefined ? [] : parse(tail);
  const missing = 8 - a.length - b.length;
  if (missing < 0 || (tail === undefined && missing !== 0)) return undefined;
  const groups = [...a, ...Array<string>(missing).fill("0"), ...b];
  const nums = groups.map((g) => Number.parseInt(g, 16));
  return nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? nums : undefined;
}

/**
 * Drops the last part of an IP address: the last octet of IPv4
 * (`203.0.113.7` becomes `203.0.113.0`) and all but the first 48 bits of IPv6.
 */
export function truncateIp(ip: string): string {
  const v4 = ip.match(/^(?:(.*:))?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) return `${v4[1] ?? ""}${v4[2]}.${v4[3]}.${v4[4]}.0`;
  const groups = expandIPv6(ip.split("%")[0] ?? ip);
  if (!groups) return ip;
  return `${groups
    .slice(0, 3)
    .map((g) => g.toString(16))
    .join(":")}::`;
}
