// How values become JSON: one copy, for what apps pass to `log()` and what the change capture reads.

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/**
 * One value as JSON can hold it, its insides untouched. Value objects are
 * written as they write themselves (Prisma's Decimal, a URL, a Luxon date),
 * and the types JSON has no place for as the nearest thing it has.
 */
export function toPlain(value: unknown, written = false): unknown {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value instanceof Uint8Array) return `base64:${toBase64(value)}`;
  const { toJSON } = value as { toJSON?: unknown };
  // Once, as JSON.stringify does: a toJSON may give back an object that has one too.
  if (typeof toJSON === "function" && !written) return toPlain(toJSON.call(value), true);
  if (value instanceof Map) return Object.fromEntries(value);
  if (value instanceof Set) return [...value];
  if (value instanceof Error) return { name: value.name, message: value.message };
  return value;
}

/** Sets a key, `__proto__` included, as a plain property. */
export function put(out: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
}

/** A copy that is JSON all the way down, sharing nothing with the value. */
export function plainCopy(value: unknown, inside: object[] = []): unknown {
  const plain = toPlain(value);
  if (plain === null || typeof plain !== "object") return plain;
  if (inside.includes(value as object) || inside.includes(plain)) return "[Circular]";
  const path = [...inside, value as object, plain];
  if (Array.isArray(plain)) return plain.map((v) => plainCopy(v, path));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(plain)) put(out, key, plainCopy(inner, path));
  return out;
}
