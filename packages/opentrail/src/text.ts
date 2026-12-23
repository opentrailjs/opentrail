/** What a character no database can store becomes, as in `String.prototype.toWellFormed`. */
const REPLACEMENT = "\uFFFD";

/**
 * Text every database can store. Postgres refuses a NUL character, and JSON
 * with half an emoji (a lone surrogate) in it, and with them the whole event.
 * Both can come from a request body, or from text cut in the middle of an
 * emoji, so without this a user could keep what they did out of the log.
 */
export function storableText(text: string): string {
  return text.replace(/\p{Cs}/gu, REPLACEMENT).replaceAll("\0", REPLACEMENT);
}

/** Every string in a value, keys included, as storable text. Dates and other values stay as they are. */
export function storableValue<T>(value: T): T {
  if (typeof value === "string") return storableText(value) as T;
  if (value === null || typeof value !== "object" || value instanceof Date) return value;
  if (Array.isArray(value)) return value.map(storableValue) as T;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    // defineProperty, so a key named __proto__ stays a plain key.
    Object.defineProperty(out, storableText(key), {
      value: storableValue(inner),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out as T;
}
