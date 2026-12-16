/** The fields a feed search looks in: what happened, who did it and to what. */
export const SEARCH_FIELDS = ["action", "actorId", "actorName", "targetType", "targetId", "targetName"] as const;

/** Longest search text a query takes. */
export const MAX_SEARCH_LENGTH = 100;

/**
 * The `LIKE` pattern for a search, with `!`, `%`, `_` and `[` escaped by `!`.
 * Lower both sides with the database's own `LOWER`, so a search always finds
 * the text as it was stored: SQLite's folds A to Z only, while JavaScript's
 * `toLowerCase` folds every letter. The same SQL works in Postgres, MySQL,
 * SQLite and SQL Server:
 *
 * ```sql
 * LOWER(actor_name) LIKE LOWER(?) ESCAPE '!'
 * ```
 */
export function searchPattern(search: string): string {
  return `%${search.replace(/[!%_[]/g, "!$&")}%`;
}
