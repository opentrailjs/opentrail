import { OpentrailError } from "./errors";
import { unlessBuilding } from "./given";
import { hmacKey, missingSecret } from "./secret";
import type { Changes } from "./types";
import { plainCopy, put } from "./values";

export const REDACTED = "[REDACTED]";

/**
 * Keys that are always redacted. A key matches when its words contain these
 * words in order, so `accessToken`, `api_key`, `X-Api-Key` and `passwordHash`
 * all match, while `tokenizer` and `author` do not. A word written in one
 * piece also matches when it ends with one of them, so `newpassword`,
 * `accesstoken` and `apikey` match too.
 *
 * `true` and `false` are kept under these keys (`hasPassword: true`), and so
 * is a number that counts tokens (`maxTokens: 4096`): neither is a secret.
 */
export const DEFAULT_REDACT_KEYS = [
  "password",
  "passwd",
  "pwd",
  "passcode",
  "dbPass",
  "smtpPass",
  "token",
  "jwt",
  "secret",
  "apiKey",
  "privateKey",
  "signingKey",
  "encryptionKey",
  "authorization",
  "cookie",
  "otp",
  "mfaCode",
  "verificationCode",
  "securityCode",
  "cardNumber",
  "creditCard",
  "cvv",
  "cvc",
  "credential",
  "passphrase",
  "accessKey",
  "connectionString",
  "dsn",
  "ssn",
  "socialSecurity",
  "bankAccountNumber",
  "routingNumber",
  "backupCode",
  "recoveryCode",
  "sessionId",
  "bearer",
  "pin",
  "iban",
] as const;

/** A key to redact, or a key to store as a hash so a change still shows. */
export type RedactKey = string | { key: string; mode: "hash" };

export interface RedactOptions {
  /**
   * Added to the default list, for every event. They match by word, as the
   * defaults do: `"salary"` also hides `baseSalary` and `salary_amount`.
   * When two keys match, `redact` wins over `hash`.
   */
  keys?: RedactKey[];
  /** Extra keys for events whose `target.type` is the table name. */
  tables?: Record<string, RedactKey[]>;
}

type Mode = "redact" | "hash";

/** A key's words, in any script. One without upper and lower case, such as Amharic or Chinese, breaks only at other characters. */
function words(key: string): string[] {
  const parts =
    key.normalize("NFC").match(/\p{Lu}+(?!\p{Ll})|\p{Lu}?\p{Ll}+|\p{N}+|[\p{Lt}\p{Lo}\p{Lm}\p{M}]+/gu) ?? [];
  return parts.map((p) => {
    const w = p.toLowerCase();
    // Passwords as password. A word such as pass or address isn't a plural.
    return w.length > 3 && /[^s]s$/.test(w) ? w.slice(0, -1) : w;
  });
}

/** A key in one piece: its letters and digits, in lower case. */
export function normalize(key: string): string {
  return key
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]/gu, "");
}

/** A key to look for: its words, and the key in one piece. */
interface Matcher {
  words: string[];
  joined: string;
  mode: Mode;
}

function matcher(key: string, mode: Mode): Matcher {
  // With no words it would match every field, or none.
  if (words(key).length === 0) {
    throw new OpentrailError("CONFIG", `The redact key "${key}" has no letters or digits.`);
  }
  return { words: words(key), joined: normalize(key), mode };
}

/**
 * Whether a key's words (`w`) contain the matcher's words in order. Keys
 * written in one piece, such as `newpassword` or `apikey`, have no word
 * breaks to split on, so a word ending with the key matches too.
 */
function matches(w: string[], m: Matcher): boolean {
  for (let i = 0; i + m.words.length <= w.length; i++) {
    if (m.words.every((s, j) => w[i + j] === s)) return true;
  }
  return w.some((part) => part.endsWith(m.joined));
}

/** The mode for a key the matchers find: redact when any of them says so. */
function strictest(w: string[], matchers: readonly Matcher[]): Mode | undefined {
  let found: Mode | undefined;
  for (const m of matchers) {
    if (!matches(w, m)) continue;
    if (m.mode === "redact") return "redact";
    found = m.mode;
  }
  return found;
}

const DEFAULTS = DEFAULT_REDACT_KEYS.map((k) => matcher(k, "redact"));

/** `maxTokens`, `prompt_tokens`, `tokenCount`: how many, when the value is a number. */
const TOKEN_COUNT = /tokens|token[^a-z]?(count|limit|usage|budget)/i;

/** Whether a default key hides this value. `pass` only as the whole key: `boardingPass` is no secret. */
function isSecret(key: string, w: string[], value: unknown): boolean {
  if (typeof value === "boolean" || (typeof value === "number" && TOKEN_COUNT.test(key))) return false;
  return normalize(key) === "pass" || strictest(w, DEFAULTS) !== undefined;
}

function toMatchers(keys: RedactKey[] | undefined): Matcher[] {
  return (keys ?? []).map((k) => (typeof k === "string" ? matcher(k, "redact") : matcher(k.key, k.mode)));
}

export interface Redactor {
  redactChanges(changes: Changes, table?: string): Promise<Changes>;
  redactValue<T>(value: T, table?: string): Promise<T>;
}

function toHex(buffer: ArrayBuffer): string {
  let hex = "";
  for (const b of new Uint8Array(buffer)) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/**
 * `hash` mode: HMAC-SHA-256 with a key derived from the app's secret, so
 * nobody can guess a short value (a salary, a phone number) by hashing
 * candidates.
 */
function hasher(secret: string): (value: unknown) => Promise<string> {
  const encoder = new TextEncoder();
  const encode = (value: unknown) => encoder.encode(JSON.stringify(value) ?? "undefined");
  const key = hmacKey(secret, "redact", ["sign"]);
  return async (value) => `hmac-sha256:${toHex(await crypto.subtle.sign("HMAC", await key, encode(value)))}`;
}

/**
 * Builds the redaction step. It always runs, as the last step before an event
 * is written. Default keys are always replaced with `"[REDACTED]"`; app keys
 * can use `hash` mode instead, which needs the secret.
 */
export function createRedactor(options: RedactOptions = {}, secret?: string): Redactor {
  return unlessBuilding(
    () => create(options, secret),
    (error) => ({ redactChanges: () => Promise.reject(error), redactValue: () => Promise.reject(error) }),
  );
}

function create(options: RedactOptions, secret: string | undefined): Redactor {
  const global = toMatchers(options.keys);
  const tables = new Map<string, Matcher[]>();
  for (const [table, keys] of Object.entries(options.tables ?? {})) tables.set(table, toMatchers(keys));
  const hashes = [options.keys, ...Object.values(options.tables ?? {})].flat().some((k) => typeof k === "object");
  if (hashes && secret === undefined) throw missingSecret('redact with mode "hash"');
  const hash = secret === undefined ? undefined : hasher(secret);

  // App keys match by word, as the defaults do. A table's own keys come first.
  function modeFor(key: string, value: unknown, table: string | undefined): Mode | undefined {
    const w = words(key);
    if (isSecret(key, w, value)) return "redact";
    return (table ? strictest(w, tables.get(table) ?? []) : undefined) ?? strictest(w, global);
  }

  async function apply(mode: Mode, value: unknown): Promise<unknown> {
    if (mode === "redact" || !hash) return REDACTED;
    if (value === null || value === undefined) return value;
    return hash(value);
  }

  /** Reads what `plainCopy` made: plain values, with nothing holding itself. */
  async function walk(value: unknown, table: string | undefined): Promise<unknown> {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const item of value) out.push(await walk(item, table));
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      const mode = modeFor(key, inner, table);
      put(out, key, mode ? await apply(mode, inner) : await walk(inner, table));
    }
    return out;
  }

  return {
    async redactChanges(changes, table) {
      const out: Changes = {};
      // Copied first, so a value object is redacted by what it writes and not by its insides.
      for (const [field, change] of Object.entries(plainCopy(changes) as Changes)) {
        const read = (value: unknown) => {
          const mode = modeFor(field, value, table);
          return mode ? apply(mode, value) : walk(value, table);
        };
        put(out, field, { before: await read(change?.before), after: await read(change?.after) });
      }
      return out;
    },
    async redactValue(value, table) {
      return (await walk(plainCopy(value), table)) as typeof value;
    },
  };
}
