/** A table name Opentrail accepts: letters, digits and _, not starting with a digit, so it needs no quoting rules. */
export const TABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The longest name Postgres keeps; MySQL takes 64. Postgres cuts a longer one, so two can end up the same. */
export const MAX_IDENTIFIER = 63;

/** FNV-1a: a short, stable hash of a name, the same in every process. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * A name Opentrail makes for an index or a trigger, such as
 * `audit_event_actor_idx`: as it is when it fits in 63 characters, and
 * otherwise cut to 54, with `_` and a hash of the whole name after it, so it
 * fits everywhere and two long names stay apart.
 */
export function identifier(name: string): string {
  if (name.length <= MAX_IDENTIFIER) return name;
  return `${name.slice(0, MAX_IDENTIFIER - 9)}_${hash(name)}`;
}
