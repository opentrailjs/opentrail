// How Drizzle's and Prisma's capture write a row's values: one copy, so they can't drift apart.
import type { Changes } from "./index";
import { toPlain } from "./values";

export type Row = Record<string, unknown>;

/**
 * Makes a value JSON-safe and comparable: dates, BigInt and bytes, and value
 * objects such as Prisma's Decimal, a Decimal.js amount or a Luxon date, as
 * their `toJSON` writes them.
 */
export function normalize(value: unknown): unknown {
  const plain = toPlain(value) ?? null;
  if (Array.isArray(plain)) return plain.map(normalize);
  if (plain === null || typeof plain !== "object") return plain;
  const out: Row = {};
  for (const [k, v] of Object.entries(plain)) out[k] = normalize(v);
  return out;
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
