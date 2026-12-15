import { OpentrailError } from "./errors";
import type { Actor, ActorType, ContextHeaderStatus, RequestContext } from "./types";

/** The header that carries the signed context through a queue message or a call between services. */
export const CONTEXT_HEADER = "opentrail-context";

/** Shortest secret accepted, in characters. 32 random characters is about 190 bits. */
export const MIN_SECRET_LENGTH = 32;

/** Default `contextMaxAge`, because a job can wait in a queue for a while. */
export const DEFAULT_CONTEXT_MAX_AGE = "7d";

/** A header older than this many seconds in the future is refused, to allow for small clock differences. */
const CLOCK_SKEW = 60;

const VERSION = "v1";
const ACTOR_TYPES: readonly ActorType[] = ["user", "system", "api_key", "agent"];

/**
 * What the header carries. Short keys keep it small. It is signed, not
 * encrypted: anyone who sees the message can read the actor, organization and IP.
 */
interface Payload {
  /** Issued at, seconds since the epoch. */
  iat: number;
  a?: Actor;
  o?: string;
  r?: string;
  t?: string;
  ip?: string;
}

/** Header values as queue clients hand them back: strings, bytes, arrays, or missing. */
export type HeaderValue = string | Uint8Array | ArrayBuffer | readonly (string | Uint8Array)[] | null | undefined;

/** A `Headers` object, or a plain object of header values such as Kafka's or RabbitMQ's message headers. */
export type HeaderSource = Headers | { readonly [key: string]: HeaderValue | unknown };

export interface ContextSigner {
  /** Signs the parts of a context that travel: actor, organization, request id, trace id and IP. */
  sign(ctx: RequestContext): Promise<string>;
  /** Checks a header value. Only a verified header returns a context. */
  verify(value: string): Promise<{ status: ContextHeaderStatus; context?: RequestContext }>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return undefined;
  }
}

function isString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function readActor(v: unknown): Actor | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const a = v as Record<string, unknown>;
  if (!ACTOR_TYPES.includes(a.type as ActorType) || !isString(a.id)) return undefined;
  const actor: Actor = { type: a.type as ActorType, id: a.id };
  if (isString(a.name)) actor.name = a.name;
  if (isString(a.onBehalfOf)) actor.onBehalfOf = a.onBehalfOf;
  return actor;
}

/** A new W3C-compatible trace id: 32 lower-case hex characters. */
export function generateTraceId(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

/**
 * Reads the trace id from a W3C `traceparent` header, so events line up with
 * the app's OpenTelemetry traces. Returns `undefined` for a missing or invalid value.
 */
export function parseTraceparent(value: string | null | undefined): string | undefined {
  const m = value?.trim().match(/^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/);
  if (!m || m[1] === "ff" || /^0+$/.test(m[2] ?? "") || /^0+$/.test(m[3] ?? "")) return undefined;
  return m[2];
}

/** Checks a secret option such as `contextSecret` and returns the secrets, newest first. */
export function normalizeSecrets(
  secret: string | readonly string[] | undefined,
  name = "contextSecret",
): string[] | undefined {
  if (secret === undefined) return undefined;
  const list = typeof secret === "string" ? [secret] : [...secret];
  if (list.length === 0) throw new OpentrailError("CONFIG", `${name} is an empty list.`);
  for (const s of list) {
    if (typeof s !== "string" || s.length < MIN_SECRET_LENGTH) {
      throw new OpentrailError(
        "CONFIG",
        `${name} must be at least ${MIN_SECRET_LENGTH} characters. Make one with \`openssl rand -base64 32\`.`,
      );
    }
  }
  return list;
}

/**
 * Signs and checks context headers with HMAC-SHA256 through Web Crypto, so it
 * runs in Node, Bun, Deno and Cloudflare Workers. The first secret signs; every
 * secret is accepted when checking, so a secret can be rotated without
 * rejecting messages already in a queue.
 */
export function createContextSigner(secrets: readonly string[], maxAgeMs: number): ContextSigner {
  if (!(maxAgeMs >= 1000)) throw new OpentrailError("CONFIG", "contextMaxAge must be at least 1s.");
  const maxAge = maxAgeMs / 1000;
  let keys: Promise<CryptoKey[]> | undefined;
  const getKeys = () => {
    keys ??= Promise.all(
      secrets.map((s) =>
        crypto.subtle.importKey("raw", encoder.encode(s), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]),
      ),
    );
    return keys;
  };
  const now = () => Math.floor(Date.now() / 1000);

  return {
    async sign(ctx) {
      const payload: Payload = { iat: now() };
      if (ctx.actor) payload.a = ctx.actor;
      if (ctx.organizationId) payload.o = ctx.organizationId;
      if (ctx.requestId) payload.r = ctx.requestId;
      if (ctx.traceId) payload.t = ctx.traceId;
      if (ctx.ip) payload.ip = ctx.ip;
      const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
      const signed = `${VERSION}.${body}`;
      const [key] = await getKeys();
      const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key as CryptoKey, encoder.encode(signed)));
      return `${signed}.${toBase64Url(mac)}`;
    },

    async verify(value) {
      const parts = value.split(".");
      if (parts.length !== 3 || parts[0] !== VERSION) return { status: "invalid" };
      const [, body = "", macText = ""] = parts;
      const mac = fromBase64Url(macText);
      if (mac?.length !== 32) return { status: "invalid" };
      const signed = encoder.encode(`${VERSION}.${body}`);
      let ok = false;
      for (const key of await getKeys()) {
        // crypto.subtle.verify compares in constant time.
        if (await crypto.subtle.verify("HMAC", key, mac, signed)) {
          ok = true;
          break;
        }
      }
      if (!ok) return { status: "invalid" };

      let payload: Payload;
      try {
        const bytes = fromBase64Url(body);
        if (!bytes) return { status: "invalid" };
        payload = JSON.parse(decoder.decode(bytes)) as Payload;
      } catch {
        return { status: "invalid" };
      }
      if (typeof payload !== "object" || payload === null || !Number.isInteger(payload.iat)) {
        return { status: "invalid" };
      }
      const age = now() - payload.iat;
      if (age < -CLOCK_SKEW) return { status: "invalid" };
      if (age > maxAge) return { status: "expired" };

      const context: RequestContext = {};
      const actor = readActor(payload.a);
      if (actor) context.actor = actor;
      if (isString(payload.o)) context.organizationId = payload.o;
      if (isString(payload.r)) context.requestId = payload.r;
      if (isString(payload.t)) context.traceId = payload.t;
      if (isString(payload.ip)) context.ip = payload.ip;
      return { status: "verified", context };
    },
  };
}

function asText(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (v instanceof Uint8Array) return decoder.decode(v);
  if (v instanceof ArrayBuffer) return decoder.decode(new Uint8Array(v));
  if (Array.isArray(v)) return asText(v[0]);
  return undefined;
}

/**
 * Finds the context header in a `Headers` object or in a queue message's
 * headers. Kafka hands back bytes, RabbitMQ strings or bytes; both work.
 * The name is matched without regard to case.
 */
export function readContextHeader(headers: HeaderSource | null | undefined): string | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get(CONTEXT_HEADER) ?? undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === CONTEXT_HEADER) return asText(value);
  }
  return undefined;
}
