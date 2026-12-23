import { createRedactor, type RedactKey, type RedactOptions } from "./redact";
import type { Changes } from "./types";

const normalize = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, "");
const keyOf = (k: RedactKey) => normalize(typeof k === "string" ? k : k.key);

/**
 * `redact.tables` is keyed by table name, but captured events have a singular
 * target type (`invoices` -> `invoice`), which is what the core redactor
 * looks up. This applies the rules listed under the table name to captured
 * changes. Keys that the core will also redact for this event (global keys and
 * the target type's own entry) are left to it, so a hashed value isn't hashed twice.
 * A table in a database schema can be listed as `crm.users` or `users`.
 */
export function tableNameRedactor(
  redact: RedactOptions | undefined,
  table: string,
  target: string,
  secret: readonly string[] | undefined,
): ((changes: Changes) => Promise<Changes>) | undefined {
  const short = table.slice(table.lastIndexOf(".") + 1);
  const listed = redact?.tables?.[table] ? table : short;
  const rules = redact?.tables?.[listed];
  if (!rules || listed === target) return undefined;
  const core = new Set([...(redact?.keys ?? []), ...(redact?.tables?.[target] ?? [])].map(keyOf));
  const own = rules.filter((k) => !core.has(keyOf(k)));
  if (own.length === 0) return undefined;
  const redactor = createRedactor({ tables: { [table]: own } }, secret?.[0]);
  return (changes) => redactor.redactChanges(changes, table);
}
