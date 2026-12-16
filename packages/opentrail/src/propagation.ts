import { OpentrailError } from "./errors";
import type { Actor, ActorType, ContextHeaderStatus, RequestContext } from "./types";

/** The header that carries the encrypted context through a queue message or a call between services. */
export const CONTEXT_HEADER = "opentrail-context";

/** Shortest secret accepted, in characters. 32 random characters is about 190 bits. */
export const MIN_SECRET_LENGTH = 32;

/** Default `contextMaxAge`: a day, for a job that waits in a queue for a while. */
export const DEFAULT_CONTEXT_MAX_AGE = "1d";

/** A header older than this many seconds in the future is refused, to allow for small clock differences. */
const CLOCK_SKEW = 60;

const VERSION = "v2";
/**
 * Each header has its own key, made with HKDF from the secret and a random
 * salt, so a key encrypts one header. One AES-GCM key with random IVs is
 * only safe for 2^32 messages, which a busy queue can reach in weeks.
 */
const SALT_BYTES = 16;
const IV_BYTES = 12;
/** AES-GCM's tag. */
const TAG_BYTES = 16;
/** Longest audience or message binding, in characters. */
const MAX_BINDING = 255;
const ACTOR_TYPES: readonly ActorType[] = ["user", "system", "api_key", "agent"];

/**
 * What the header carries, encrypted with AES-GCM, so the actor,
 * organization and IP can't be read on the way and nothing can be changed.
 * Short keys keep it small.
 */
interface Payload {
  /** Issued at, seconds since the epoch. */
  iat: number;
  /** The `contextAudience` it was made for. */
  aud?: string;
  /** The message it was bound to. */
  b?: string;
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

/** Who a context header is for. */
export interface ContextBinding {
  /** The `contextAudience` of the service the header is for, such as `"billing-worker"`. */
  audience?: string | undefined;
  /** The message the header is for, such as a job id: the receiver passes the same `bind` to `withHeaders`. */
  bind?: string | undefined;
}

export interface ContextSigner {
  /** Encrypts the parts of a context that travel: actor, organization, request id, trace id and IP. */
  sign(ctx: RequestContext, binding?: ContextBinding): Promise<string>;
  /** Checks a header value against what the receiver expects. Only a verified header returns a context. */
  verify(value: string, expected?: ContextBinding): Promise<{ status: ContextHeaderStatus; context?: RequestContext }>;
}

/** Checks an audience or message binding: a string of 1 to 255 characters, or left out. */
export function checkBinding(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_BINDING) {
    throw new OpentrailError("VALIDATION", `${name} must be a string of 1 to ${MAX_BINDING} characters.`);
  }
  return value;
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
 * Encrypts and checks context headers with AES-GCM through Web Crypto, so it
 * runs in Node, Bun, Deno and Cloudflare Workers. Each header's key comes
 * from a secret and the header's own salt through HKDF. The first secret
 * encrypts; every one is tried when reading, so a secret can be rotated
 * without refusing messages already in a queue.
 */
export function createContextSigner(secrets: readonly string[], maxAgeMs: number): ContextSigner {
  if (!(maxAgeMs >= 1000)) throw new OpentrailError("CONFIG", "contextMaxAge must be at least 1s.");
  const maxAge = maxAgeMs / 1000;
  let bases: Promise<CryptoKey[]> | undefined;
  const getBases = () => {
    bases ??= Promise.all(
      secrets.map((secret) => crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"])),
    );
    return bases;
  };
  const headerKey = (base: CryptoKey, salt: Uint8Array<ArrayBuffer>) =>
    crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode("opentrail context header v2") },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  const now = () => Math.floor(Date.now() / 1000);
  const aad = encoder.encode(VERSION);

  return {
    async sign(ctx, binding) {
      const payload: Payload = { iat: now() };
      const audience = checkBinding(binding?.audience, "audience");
      const bind = checkBinding(binding?.bind, "bind");
      if (audience !== undefined) payload.aud = audience;
      if (bind !== undefined) payload.b = bind;
      if (ctx.actor) payload.a = ctx.actor;
      if (ctx.organizationId) payload.o = ctx.organizationId;
      if (ctx.requestId) payload.r = ctx.requestId;
      if (ctx.traceId) payload.t = ctx.traceId;
      if (ctx.ip) payload.ip = ctx.ip;
      const [base] = await getBases();
      const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const sealed = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: aad },
          await headerKey(base as CryptoKey, salt),
          encoder.encode(JSON.stringify(payload)),
        ),
      );
      const out = new Uint8Array(SALT_BYTES + IV_BYTES + sealed.length);
      out.set(salt);
      out.set(iv, SALT_BYTES);
      out.set(sealed, SALT_BYTES + IV_BYTES);
      return `${VERSION}.${toBase64Url(out)}`;
    },

    async verify(value, expected) {
      const parts = value.split(".");
      if (parts.length !== 2 || parts[0] !== VERSION) return { status: "invalid" };
      const bytes = fromBase64Url(parts[1] ?? "");
      if (!bytes || bytes.length <= SALT_BYTES + IV_BYTES + TAG_BYTES) return { status: "invalid" };
      const salt = bytes.slice(0, SALT_BYTES);
      const iv = bytes.subarray(SALT_BYTES, SALT_BYTES + IV_BYTES);
      let plain: ArrayBuffer | undefined;
      for (const base of await getBases()) {
        try {
          plain = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv, additionalData: aad },
            await headerKey(base, salt),
            bytes.subarray(SALT_BYTES + IV_BYTES),
          );
          break;
        } catch {
          // Try the next secret.
        }
      }
      if (!plain) return { status: "invalid" };

      let payload: Payload;
      try {
        payload = JSON.parse(decoder.decode(plain)) as Payload;
      } catch {
        return { status: "invalid" };
      }
      if (typeof payload !== "object" || payload === null || !Number.isInteger(payload.iat)) {
        return { status: "invalid" };
      }
      if (payload.aud !== expected?.audience) return { status: "wrong_audience" };
      if (payload.b !== expected?.bind) return { status: "wrong_message" };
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
