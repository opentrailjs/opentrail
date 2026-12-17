/** A Node request's header object. */
export type NodeHeaders = Record<string, string | string[] | number | undefined>;

/** Turns Node's header object into a standard `Headers`. */
export function nodeHeaders(raw: NodeHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined || name.startsWith(":")) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      try {
        headers.append(name, String(item));
      } catch {
        // A header Headers won't accept (a bad name or value) is skipped, not fatal.
      }
    }
  }
  return headers;
}
