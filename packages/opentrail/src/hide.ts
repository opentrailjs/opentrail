import { OpentrailError } from "./errors";
import type { AuditEvent } from "./types";

/**
 * A part of each event `authorize` can keep from a reader: the request's
 * `ip` or `userAgent`, all of `changes`, `metadata` or `fields`, or one key
 * of them, such as `"changes.salary"`.
 *
 * Names can't be hidden: the feed's `search` matches them, so a reader could
 * still find them out.
 */
export type HiddenField =
  | "ip"
  | "userAgent"
  | "changes"
  | "metadata"
  | "fields"
  | `changes.${string}`
  | `metadata.${string}`
  | `fields.${string}`;

const WHOLE = ["ip", "userAgent", "changes", "metadata", "fields"];
const BAGS = ["changes", "metadata", "fields"] as const;
type Bag = (typeof BAGS)[number];

/** The `hide` from `authorize`, checked. A name it doesn't know is an error, so a typo never shows a field. */
export function toHide(value: unknown): HiddenField[] | undefined {
  if (value === undefined || value === null) return undefined;
  const bad = (why: string) =>
    new OpentrailError(
      "CONFIG",
      `authorize returned a hide ${why}. Hide ${WHOLE.join(", ")}, or one key of changes, metadata or fields, such as "changes.salary".`,
    );
  if (!Array.isArray(value)) throw bad("that is not a list");
  for (const name of value) {
    if (typeof name !== "string") throw bad("with an item that is not text");
    const dot = name.indexOf(".");
    const known =
      dot < 0
        ? WHOLE.includes(name)
        : (BAGS as readonly string[]).includes(name.slice(0, dot)) && dot < name.length - 1;
    if (!known) throw bad(`with "${name}", which is not a part of an event`);
  }
  return value.length > 0 ? [...(value as HiddenField[])] : undefined;
}

function without<T extends object>(bag: T, key: string): T | undefined {
  if (!Object.hasOwn(bag, key)) return bag;
  const rest = { ...bag } as Record<string, unknown>;
  delete rest[key];
  return Object.keys(rest).length > 0 ? (rest as T) : undefined;
}

/**
 * The event as a reader sees it when `authorize` hides `hide`. Every route of
 * `audit.handler` applies it, `queryEvents` in plugin routes too. Use it in a
 * plugin route that reads events some other way, with `scope.hide`.
 */
export function hideFields<E extends AuditEvent>(event: E, hide: readonly HiddenField[] | undefined): E {
  if (!hide || hide.length === 0) return event;
  const out: E = { ...event };
  for (const name of hide) {
    if (name === "ip" || name === "userAgent") {
      const context = out.context && without(out.context, name);
      if (context) out.context = context;
      else delete out.context;
      continue;
    }
    const dot = name.indexOf(".");
    const part = (dot < 0 ? name : name.slice(0, dot)) as Bag;
    const bag = out[part] as Record<string, unknown> | undefined;
    const kept = dot < 0 || !bag ? undefined : without(bag, name.slice(dot + 1));
    if (kept) (out as Record<string, unknown>)[part] = kept;
    else delete out[part];
  }
  return out;
}
