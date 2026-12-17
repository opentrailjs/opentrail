// How Drizzle's and Prisma's capture write a row's values: one copy, so they can't drift apart.
import type { Changes } from "./index";

export type Row = Record<string, unknown>;

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/**
 * Makes a value JSON-safe and comparable: dates, BigInt and bytes, and value
 * objects such as Prisma's Decimal, a Decimal.js amount or a Luxon date, as
 * their `toJSON` writes them.
 */
export function normalize(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return `base64:${toBase64(value)}`;
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "object") {
    // Prisma.Decimal and similar value objects say how they want to be written.
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") return normalize(toJSON.call(value));
    const out: Row = {};
    for (const [k, v] of Object.entries(value as Row)) out[k] = normalize(v);
    return out;
  }
  return value;
}

export function stableString(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableString).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value as Row).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableString((value as Row)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Fields whose value differs between two rows, leaving out ignored ones. */
export function diff(ignore: Set<string>, before: Row | null, after: Row | null): Changes {
  const changes: Changes = {};
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  for (const key of keys) {
    if (ignore.has(key)) continue;
    const b = normalize(before?.[key]);
    const a = normalize(after?.[key]);
    if (stableString(a) === stableString(b)) continue;
    changes[key] = { before: b, after: a };
  }
  return changes;
}

/** A filter's shape with every value replaced by `?`, so a summary event names the fields but not the data. */
export function filterShape(where: unknown): string {
  const shape = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(shape);
    if (v !== null && typeof v === "object" && !(v instanceof Date) && !(v instanceof Uint8Array)) {
      const out: Row = {};
      for (const [k, inner] of Object.entries(v as Row)) out[k] = shape(inner);
      return out;
    }
    return "?";
  };
  if (where === undefined || where === null) return "all rows";
  if (typeof where === "object" && Object.keys(where as Row).length === 0) return "all rows";
  return JSON.stringify(shape(where));
}
