import { and, asc, desc, eq, getTableColumns, gt, gte, inArray, isNull, lt, lte, or, type SQL, sql } from "drizzle-orm";
import { checkMaxParameters, chunks } from "../adapter";
import { readById } from "../feed-order";
import { TABLE_NAME_PATTERN } from "../identifier";
import {
  type AdapterOptions,
  createAdapter,
  EVENT_COLUMN_FIELDS,
  type FieldDef,
  idTimestamp,
  type OpentrailAdapter,
  OpentrailError,
  type OpentrailSchema,
  SEARCH_FIELDS,
  searchPattern,
} from "../index";
import { type AnyDrizzle, detectProvider, primaryOf } from "./dialect";
import { pluginTable } from "./fields";
import { generateDrizzleSchema } from "./generate";
import { auditTable, type DrizzleProvider } from "./schema";

export interface DrizzleAdapterOptions extends AdapterOptions {
  /** `"pg"`, `"mysql"` or `"sqlite"`. Read from the database when left out. */
  provider?: DrizzleProvider;
}

/** Rows a DELETE removed, from whichever shape the driver returns. */
/**
 * Rows a write changed, from whatever the driver returns: `rowCount`
 * (node-postgres, PGlite), `count` on the result list (postgres-js),
 * `affectedRows` on the first item (mysql2), `rowsAffected` (libSQL) or
 * `changes` (better-sqlite3).
 */
function affectedRows(result: AnyDrizzle, fallback: number): number {
  const places = Array.isArray(result) ? [result, result[0]] : [result];
  for (const r of places) {
    for (const key of ["rowCount", "count", "affectedRows", "rowsAffected", "changes"]) {
      const n = r?.[key];
      if (typeof n === "number") return n;
    }
  }
  return fallback;
}

/** Most bound values in one statement, by database. Cloudflare D1 allows 100: pass `maxParameters: 100` there. */
const MAX_PARAMETERS: Record<DrizzleProvider, number> = { pg: 65535, mysql: 65535, sqlite: 999 };

/**
 * Stores Opentrail events with Drizzle, in Postgres, MySQL or SQLite.
 * Create the table first with `npx opentrail generate` and a drizzle-kit migration.
 *
 * ```ts
 * export const audit = opentrail({ database: drizzleAdapter(db, { provider: "pg" }) });
 * ```
 */
export function drizzleAdapter(database: AnyDrizzle, options: DrizzleAdapterOptions = {}): OpentrailAdapter {
  const db = primaryOf(database);
  const provider = detectProvider(db, options.provider);
  const tableName = options.tableName ?? "audit_event";
  if (!TABLE_NAME_PATTERN.test(tableName)) {
    throw new OpentrailError("CONFIG", `Invalid table name "${tableName}". Use letters, digits and underscores.`);
  }
  const maxParameters = checkMaxParameters(options.maxParameters, MAX_PARAMETERS[provider]);
  // One shape for all three tables: they share column keys, only the column types differ.
  type Table = ReturnType<typeof auditTable> & Record<string, AnyDrizzle>;
  // A rename of a plugin's field waits for `configure`, when the plugins are known.
  const ownRenames = Object.fromEntries(
    Object.entries(options.fields ?? {}).filter(([field]) =>
      (EVENT_COLUMN_FIELDS as readonly string[]).includes(field),
    ),
  );
  let table = auditTable(provider, tableName, {}, ownRenames) as Table;
  let schema: OpentrailSchema = { fields: {}, tables: {} };
  const pluginTables = new Map<string, AnyDrizzle>();
  const pluginTableFor = (name: string) => {
    const def = schema.tables[name];
    if (!def) throw new OpentrailError("CONFIG", `No plugin table named "${name}".`);
    let t = pluginTables.get(name);
    if (!t) {
      t = pluginTable(provider, name, def);
      pluginTables.set(name, t);
    }
    return { t, def };
  };

  /**
   * Every column of a table, with its plugin JSON columns as text on Postgres
   * and MySQL. Drivers parse JSON or not (MariaDB's hands it back as text), and
   * Drizzle's Postgres JSON columns parse a string again, so a JSON string that
   * looks like JSON would change: `createAdapter` parses the text once.
   */
  const columnsOf = (t: AnyDrizzle, fields: Record<string, FieldDef>) => {
    const columns: Record<string, unknown> = { ...getTableColumns(t) };
    if (provider === "sqlite") return columns;
    for (const [name, def] of Object.entries(fields)) {
      if (def.type !== "json") continue;
      columns[name] = provider === "pg" ? sql`${t[name]}::text` : sql`CAST(${t[name]} AS CHAR)`;
    }
    return columns;
  };
  const events = () => columnsOf(table, schema.fields);

  return createAdapter({
    id: "drizzle",
    readsJSONAsText: provider !== "sqlite",
    tableName,
    ...(options.fields ? { fields: options.fields } : {}),
    maxParameters,
    async insert(rows, { tx }) {
      const keyed = rows.some((r) => r.idempotencyKey !== null && r.idempotencyKey !== undefined);
      const build = (executor: AnyDrizzle, part: typeof rows) => {
        const insert = executor.insert(table).values(part);
        if (!keyed) return insert;
        // A no-op update: MySQL keeps the stored row. Only the id and the idempotency key are unique.
        if (provider === "mysql") return insert.onDuplicateKeyUpdate({ set: { id: sql`${table.id}` } });
        // DO NOTHING doesn't abort a Postgres transaction the way a unique violation would.
        return insert.onConflictDoNothing({ target: table.idempotencyKey });
      };
      // Each row binds one value per column: split the rows to stay under the database's limit.
      const parts = chunks(rows, Math.max(1, Math.floor(maxParameters / Object.keys(getTableColumns(table)).length)));
      if (tx !== undefined || parts.length === 1) {
        for (const part of parts) await build(tx ?? db, part);
      } else if (typeof db.batch === "function") {
        // D1 and libSQL run a batch atomically (D1 has no transactions).
        await db.batch(parts.map((part) => build(db, part)));
      } else if (db.resultKind === "sync") {
        // better-sqlite3 runs transactions synchronously.
        db.transaction((t: AnyDrizzle) => {
          for (const part of parts) build(t, part).run();
        });
      } else {
        // More than one statement: keep them in one transaction, so the call stays all or nothing.
        await db.transaction(async (t: AnyDrizzle) => {
          for (const part of parts) await build(t, part);
        });
      }
    },
    async getByIdempotencyKeys(keys, { tx }) {
      return (tx ?? db).select(events()).from(table).where(inArray(table.idempotencyKey, keys));
    },
    async query(q) {
      const where: (SQL | undefined)[] = [];
      if (q.targetType !== undefined) where.push(eq(table.targetType, q.targetType));
      if (q.targetId !== undefined) where.push(eq(table.targetId, q.targetId));
      if (q.actorType !== undefined) where.push(eq(table.actorType, q.actorType));
      if (q.actorId !== undefined) where.push(eq(table.actorId, q.actorId));
      if (q.actions !== undefined) where.push(inArray(table.action, q.actions));
      if (q.organizationId !== undefined) where.push(eq(table.organizationId, q.organizationId));
      if (q.traceId !== undefined) where.push(eq(table.traceId, q.traceId));
      if (q.onBehalfOf !== undefined) where.push(eq(table.onBehalfOf, q.onBehalfOf));
      if (q.outcome !== undefined) where.push(eq(table.outcome, q.outcome));
      if (q.search !== undefined) {
        const pattern = searchPattern(q.search);
        where.push(or(...SEARCH_FIELDS.map((f) => sql`lower(${table[f]}) like lower(${pattern}) escape '!'`)));
      }
      if (q.from !== undefined) where.push(gte(table.occurredAt, q.from));
      if (q.to !== undefined) where.push(lt(table.occurredAt, q.to));
      if (q.cursor !== undefined) {
        // The id holds the event time, so this lets the database use the time indexes.
        where.push(lte(table.occurredAt, new Date(idTimestamp(q.cursor))));
        where.push(lt(table.id, q.cursor));
      }
      const ids = readById(q);
      // Drizzle makes a descending Postgres index with NULLS LAST, while DESC alone means nulls first:
      // sorted that way, the database can't use the index and sorts every event of the organization.
      const newestFirst = provider === "pg" ? sql`${table.occurredAt} desc nulls last` : desc(table.occurredAt);
      if (ids?.from !== undefined) where.push(gte(table.id, ids.from));
      if (ids?.before !== undefined) where.push(lt(table.id, ids.before));
      return db
        .select(events())
        .from(table)
        .where(and(...where))
        .orderBy(...(ids ? [] : [newestFirst]), desc(table.id))
        .limit(q.limit);
    },
    async get(id) {
      const rows = await db.select(events()).from(table).where(eq(table.id, id)).limit(1);
      return rows[0] ?? null;
    },
    async deleteEvents(ids) {
      const result = await db.delete(table).where(inArray(table.id, ids));
      return affectedRows(result, ids.length);
    },
    configure(next) {
      schema = next;
      table = auditTable(provider, tableName, next.fields, options.fields) as Table;
      pluginTables.clear();
    },
    async readAfter({ after, limit }) {
      // By id alone: a time bound would leave out a row whose time isn't the one in its id, so verify() would never see it.
      return db
        .select(events())
        .from(table)
        .where(after === undefined ? undefined : gt(table.id, after))
        .orderBy(asc(table.id))
        .limit(limit);
    },
    async getRow(name, key, { tx }) {
      const { t, def } = pluginTableFor(name);
      const rows = await (tx ?? db).select(columnsOf(t, def.fields)).from(t).where(eq(t[def.primaryKey], key)).limit(1);
      return rows[0] ?? null;
    },
    async readRows(name, { after, limit, order }) {
      const { t, def } = pluginTableFor(name);
      const key = t[def.primaryKey];
      const newestFirst = order === "desc";
      return db
        .select(columnsOf(t, def.fields))
        .from(t)
        .where(after === undefined ? undefined : newestFirst ? lt(key, after) : gt(key, after))
        .orderBy(newestFirst ? desc(key) : asc(key))
        .limit(limit);
    },
    async insertRow(name, row, { tx }) {
      const { t, def } = pluginTableFor(name);
      const insert = (tx ?? db).insert(t).values(row);
      // A no-op update keeps the stored row on MySQL; the append-only guard allows it, because nothing changes.
      if (provider === "mysql")
        await insert.onDuplicateKeyUpdate({ set: { [def.primaryKey]: sql`${t[def.primaryKey]}` } });
      else await insert.onConflictDoNothing({ target: t[def.primaryKey] });
    },
    async upsertRow(name, row) {
      const { t, def } = pluginTableFor(name);
      const { [def.primaryKey]: _key, ...rest } = row;
      const insert = db.insert(t).values(row);
      if (provider === "mysql") await insert.onDuplicateKeyUpdate({ set: rest });
      else await insert.onConflictDoUpdate({ target: t[def.primaryKey], set: rest });
    },
    async updateRow(name, key, values, { where }) {
      const { t, def } = pluginTableFor(name);
      const update = db
        .update(t)
        .set(values)
        .where(
          and(
            eq(t[def.primaryKey], key),
            where.equals === null ? isNull(t[where.field]) : eq(t[where.field], where.equals),
          ),
        );
      if (provider !== "mysql") {
        // The rows it changed, read back: every Postgres and SQLite driver returns those the same way.
        return (await update.returning({ key: t[def.primaryKey] })).length > 0;
      }
      const changed = affectedRows(await update, -1);
      if (changed < 0) {
        throw new OpentrailError("WRITE_FAILED", "The MySQL driver didn't say how many rows the update changed.");
      }
      return changed > 0;
    },
    async deleteRow(name, key, { where }) {
      const { t, def } = pluginTableFor(name);
      const remove = db
        .delete(t)
        .where(
          and(
            eq(t[def.primaryKey], key),
            where.equals === null ? isNull(t[where.field]) : eq(t[where.field], where.equals),
          ),
        );
      if (provider !== "mysql") return (await remove.returning({ key: t[def.primaryKey] })).length > 0;
      const deleted = affectedRows(await remove, -1);
      if (deleted < 0) {
        throw new OpentrailError("WRITE_FAILED", "The MySQL driver didn't say how many rows the delete removed.");
      }
      return deleted > 0;
    },
    schema: {
      generate: ({ tableName: name }) =>
        generateDrizzleSchema({
          provider,
          tableName: name,
          schema,
          ...(options.fields ? { fields: options.fields } : {}),
        }),
      provider,
    },
  });
}
