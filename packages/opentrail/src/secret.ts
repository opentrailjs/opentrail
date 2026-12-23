import { OpentrailError } from "./errors";
import { asUnset, givenSecrets, notSet } from "./given";

/** The environment variable read when the `secret` option isn't set. */
export const SECRET_ENV = "OPENTRAIL_SECRET";
/** Shortest secret, in characters. */
export const MIN_SECRET_LENGTH = 32;

const encoder = new TextEncoder();

/** `OPENTRAIL_SECRET`, where the runtime has `process.env`. */
function envSecret(): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  const value = env?.[SECRET_ENV];
  return value === undefined || value === "" ? undefined : value;
}

/**
 * The app's secrets, newest first: the `secret` option, or else
 * `OPENTRAIL_SECRET` from the environment. `undefined` when neither is set.
 */
export function resolveSecret(option: string | readonly (string | undefined)[] | undefined): string[] | undefined {
  const fromEnv = option === undefined;
  const value = fromEnv ? envSecret() : option;
  if (value === undefined) return undefined;
  const name = fromEnv ? SECRET_ENV : "secret";
  if (value === "") throw notSet(name);
  const list = typeof value === "string" ? [value] : givenSecrets(value, name);
  if (list.length === 0) throw new OpentrailError("CONFIG", `${name} is an empty list.`);
  for (const s of list) {
    if (typeof s !== "string" || s.length < MIN_SECRET_LENGTH) {
      throw new OpentrailError(
        "CONFIG",
        `${name} must be at least ${MIN_SECRET_LENGTH} characters. Make one with \`npx opentrail secret\`.`,
      );
    }
  }
  return list;
}

/** The error for a feature that needs the secret when none is set. */
export function missingSecret(what: string): OpentrailError {
  return asUnset(
    new OpentrailError(
      "CONFIG",
      `${what} needs the secret option or ${SECRET_ENV}. Make one with \`npx opentrail secret\`.`,
    ),
  );
}

/** A secret as an HKDF key, to derive each feature's own key from. */
export function hkdfBase(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
}

/**
 * An HMAC-SHA-256 key for one feature, derived from the secret with HKDF, so
 * no two features share a key and none uses the secret itself.
 */
export async function hmacKey(
  secret: string,
  purpose: string,
  usages: readonly ("sign" | "verify")[],
): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode(`opentrail.${purpose}.v1`), info: encoder.encode(purpose) },
    await hkdfBase(secret),
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    [...usages],
  );
}

/** Options replaced by `secret`, as `[path, read]`, so an app that still passes one hears about it. */
const REPLACED: readonly [string, (options: Record<string, unknown>) => unknown][] = [
  ["contextSecret", (o) => o.contextSecret],
  ["checkpoints.secret", (o) => (o.checkpoints as Record<string, unknown> | undefined)?.secret],
  ["personalData.secret", (o) => (o.personalData as Record<string, unknown> | undefined)?.secret],
  ["redact.hashKey", (o) => (o.redact as Record<string, unknown> | undefined)?.hashKey],
];

/** Refuses the per-feature secrets that one `secret` replaced. */
export function refuseReplacedSecrets(options: object): void {
  for (const [path, read] of REPLACED) {
    if (read(options as Record<string, unknown>) !== undefined) {
      throw new OpentrailError(
        "CONFIG",
        `${path} is now the secret option (or ${SECRET_ENV}): one secret that every feature derives its own key from.`,
      );
    }
  }
}
