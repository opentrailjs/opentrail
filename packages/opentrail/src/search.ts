/** The fields a feed search looks in: what happened, who did it and to what. */
export const SEARCH_FIELDS = ["action", "actorId", "actorName", "targetType", "targetId", "targetName"] as const;

/** Longest search text a query takes. */
export const MAX_SEARCH_LENGTH = 100;

/**
 * The `LIKE` pattern for a search, in lower case, with `!`, `%`, `_` and `[`
 * escaped by `!`. The same SQL works in Postgres, MySQL, SQLite and SQL Server:
 *
 * ```sql
 * LOWER(actor_name) LIKE ? ESCAPE '!'
 * ```
 */
export function searchPattern(search: string): string {
  return `%${search.toLowerCase().replace(/[!%_[]/g, "!$&")}%`;
}
