import { sql } from "kysely";
import { checkMaxParameters } from "../adapter";
import { readById } from "../feed-order";
import {
  type AdapterOptions,
  type AdapterRow,
  columnOf,
  createAdapter,
  type FieldDef,
  idTimestamp,
  type OpentrailAdapter,
  OpentrailError,
  type OpentrailSchema,
  eventColumns as resolveEventColumns,
  SEARCH_FIELDS,
  searchPattern,
  type TableDef,
} from "../index";
import { migrationPlan } from "./migrate";
import { checkTableName, generateKyselySchema, type KyselyProvider } from "./sql";

/**
 * Kysely's database and transaction types depend on the app's own table
 * types. Opentrail only calls the query builder methods every dialect shares.
 */
// biome-ignore lint/suspicious/noExplicitAny: Kysely's types depend on the app's database interface.
export type AnyKysely = any;

export interface KyselyAdapterOptions extends AdapterOptions {
  /** `"pg"`, `"mysql"`, `"sqlite"` or `"mssql"`. Read from the Kysely dialect when left out. */
  provider?: KyselyProvider;
}

/** Kysely's dialect adapters, by class name. Dialects from other packages (Neon, PlanetScale, D1, libSQL) extend these. */
const ADAPTER_CLASSES: Record<string, KyselyProvider> = {
  PostgresAdapter: "pg",
  MysqlAdapter: "mysql",
  SqliteAdapter: "sqlite",
  MssqlAdapter: "mssql",
};

/** Reads the database type from a Kysely instance's dialect adapter. */
export function detectKyselyProvider(db: AnyKysely, given?: KyselyProvider): KyselyProvider {
  let found: KyselyProvider | undefined;
  let proto = db?.getExecutor?.()?.adapter;
  while (proto && !found) {
    found = ADAPTER_CLASSES[proto.constructor?.name as string];
    proto = Object.getPrototypeOf(proto);
  }
  if (!found) {
    if (given) return given;
    if (typeof db?.selectFrom !== "function") throw new OpentrailError("CONFIG", "Expected a Kysely instance.");
    throw new OpentrailError(
      "CONFIG",
      'Couldn\'t tell which database this Kysely dialect is for. Pass provider: "pg", "mysql", "sqlite" or "mssql".',
    );
  }
  if (given && given !== found) {
    throw new OpentrailError("CONFIG", `provider is "${given}", but the Kysely dialect is for ${found}.`);
  }
  return found;
}

/** The event table's own fields that aren't text. */
const OWN_TYPES: Readonly<Record<string, FieldDef["type"]>> = {
  occurredAt: "date",
  changes: "json",
  context: "json",
  metadata: "json",
};

/** Most bound values in one statement, by database. Cloudflare D1 allows 100: pass `maxParameters: 100` there. */
const MAX_PARAMETERS: Record<KyselyProvider, number> = { pg: 65535, mysql: 65535, sqlite: 999, mssql: 2100 };

/** `2026-12-13T16:35:51.123Z` as the UTC text MySQL and SQL Server store, whatever the driver's time zone. */
function utcText(date: Date, provider: "mysql" | "mssql"): string {
  const iso = date.toISOString().slice(0, 23);
  return provider === "mysql" ? iso.replace("T", " ") : iso;
}

/** True for a unique-key violation, which is how SQL Server reports a repeated idempotency key. */
function isDuplicateKey(error: unknown): boolean {
  for (let e = error as { number?: number; message?: string; cause?: unknown } | undefined; e; e = e.cause as never) {
    if (e.number === 2601 || e.number === 2627) return true;
    if (typeof e.message === "string" && /duplicate key/i.test(e.message)) return true;
  }
  return false;
}

/**
 * Inserts one row on SQL Server unless a row with its `column` value is
 * stored. A duplicate-key error, even one the code catches, dooms the caller's
 * transaction when XACT_ABORT is ON, so this raises none. The check and the
 * insert are one statement, so UPDLOCK and HOLDLOCK hold the value's range
 * until the insert commits, with or without the caller's transaction, and two
 * writers can't both find it free. (`IF NOT EXISTS ... INSERT` is two
 * statements: outside a transaction the lock went with the first.)
 */
async function insertUnlessStored(
  executor: AnyKysely,
  table: string,
  values: Record<string, unknown>,
  column: string,
): Promise<void> {
  const columns = Object.keys(values);
  await sql`INSERT INTO ${sql.table(table)} (${sql.join(columns.map((c) => sql.ref(c)))}) SELECT ${sql.join(columns.map((c) => values[c]))} WHERE NOT EXISTS (SELECT 1 FROM ${sql.table(table)} WITH (UPDLOCK, HOLDLOCK) WHERE ${sql.ref(column)} = ${values[column]})`.execute(
    executor,
  );
}

/**
 * Stores Opentrail events with Kysely, in Postgres, MySQL, SQLite or SQL
 * Server. Create the tables first with `npx opentrail migrate`, or with the
 * SQL from `npx opentrail generate --adapter kysely`.
 *
 * ```ts
 * export const audit = opentrail({ database: kyselyAdapter(db) });
 * ```
 */
export function kyselyAdapter(db: AnyKysely, options: KyselyAdapterOptions = {}): OpentrailAdapter {
  const provider = detectKyselyProvider(db, options.provider);
  const tableName = options.tableName ?? "audit_event";
  try {
    checkTableName(tableName);
  } catch (error) {
    throw new OpentrailError("CONFIG", (error as Error).message.replace(/^\[opentrail\] /, ""));
  }
  const maxParameters = checkMaxParameters(options.maxParameters, MAX_PARAMETERS[provider]);
  let schema: OpentrailSchema = { fields: {}, tables: {} };

  /**
   * Field -> column for the event table with its plugin columns, after
   * `fields`. Worked out on first use, and again after `configure`, so a
   * rename of a plugin's field is checked once the plugins are known.
   */
  let columnsOf: Map<string, string> | undefined;
  const col = (field: string): string => {
    columnsOf ??= resolveEventColumns(schema.fields, options.fields);
    return columnsOf.get(field) as string;
  };
  const eventColumns = () => {
    columnsOf ??= resolveEventColumns(schema.fields, options.fields);
    return [...columnsOf].map(([field, column]): [string, string, FieldDef["type"] | undefined] => [
      field,
      column,
      OWN_TYPES[field] ?? schema.fields[field]?.type,
    ]);
  };
  const tableColumns = (table: string) => {
    const def = schema.tables[table];
    if (!def) throw new OpentrailError("CONFIG", `No plugin table named "${table}".`);
    return {
      def,
      columns: Object.entries(def.fields).map(
        ([name, fd]) => [name, columnOf(name, fd), fd.type] as [string, string, FieldDef["type"]],
      ),
    };
  };
  /** A plugin table's column for a field. */
  const tableCol = (def: TableDef, field: string) => columnOf(field, def.fields[field]);

  /** Postgres and MySQL drivers hand JSON back parsed; SQLite and SQL Server store it as text. */
  const jsonType = provider === "pg" || provider === "mysql";

  /**
   * A value on its way in: dates as UTC text (MySQL, SQL Server) or
   * milliseconds (SQLite), booleans as numbers in SQLite, JSON as text.
   * Where the database has no JSON type, createAdapter has already made it text.
   */
  const toDb = (value: unknown, type: FieldDef["type"] | undefined): unknown => {
    if (value === null || value === undefined) return null;
    if (type === "json") return jsonType ? JSON.stringify(value) : value;
    if (value instanceof Date) {
      if (provider === "sqlite") return value.getTime();
      if (provider === "mysql" || provider === "mssql") return utcText(value, provider);
      return value;
    }
    if (typeof value === "boolean" && provider === "sqlite") return value ? 1 : 0;
    return value;
  };

  /** A database row (columns) from a row of fields. */
  const toColumns = (row: Record<string, unknown>, columns: [string, string, FieldDef["type"] | undefined][]) => {
    const out: Record<string, unknown> = {};
    for (const [field, col, type] of columns) out[col] = toDb(row[field], type);
    return out;
  };

  /**
   * The select list: each column as its field name, dates as UTC text on
   * MySQL and SQL Server, and JSON as text on Postgres and MySQL. Drivers
   * parse JSON or not (MariaDB's hands it back as text), and a JSON string
   * that looks like JSON would be parsed twice: `createAdapter` parses the text once.
   */
  const selection = (columns: [string, string, FieldDef["type"] | undefined][]) => {
    return columns.map(([field, col, type]) => {
      const ref = sql.ref(col);
      if (type === "json" && provider === "pg") return sql`${ref}::text`.as(field);
      if (type === "json" && provider === "mysql") return sql`CAST(${ref} AS CHAR)`.as(field);
      if (type === "date" && provider === "mysql") return sql`CAST(${ref} AS CHAR)`.as(field);
      if (type === "date" && provider === "mssql") return sql`CONVERT(varchar(23), ${ref}, 126)`.as(field);
      return ref.as(field);
    });
  };

  /** Turns the UTC text from `selection` back into dates. */
  const fromDb = <T extends Record<string, unknown>>(
    row: T,
    columns: [string, string, FieldDef["type"] | undefined][],
  ) => {
    if (provider !== "mysql" && provider !== "mssql") return row;
    const out: Record<string, unknown> = { ...row };
    for (const [field, , type] of columns) {
      const v = out[field];
      if (type === "date" && typeof v === "string") out[field] = new Date(`${v.replace(" ", "T")}Z`);
    }
    return out as T;
  };

  const limited = (qb: AnyKysely, n: number) => (provider === "mssql" ? qb.top(n) : qb.limit(n));

  const selectEvents = (executor: AnyKysely) => executor.selectFrom(tableName).select(selection(eventColumns()));

  const readEvents = async (qb: AnyKysely): Promise<AdapterRow[]> => {
    const rows = (await qb.execute()) as Record<string, unknown>[];
    const cols = eventColumns();
    return rows.map((r) => fromDb(r, cols) as AdapterRow);
  };

  const insertEvents = async (executor: AnyKysely, rows: AdapterRow[]) => {
    const cols = eventColumns();
    const values = rows.map((r) => toColumns(r as Record<string, unknown>, cols));
    const keyed = rows.some((r) => r.idempotencyKey !== null && r.idempotencyKey !== undefined);
    if (provider === "mssql" && keyed) {
      // SQL Server has no ON CONFLICT: insert each event with a key on its own, unless its key is stored.
      const key = col("idempotencyKey");
      const plain = values.filter((v) => v[key] === null);
      for (const v of values) {
        if (v[key] === null) continue;
        await insertUnlessStored(executor, tableName, v, key);
      }
      if (plain.length > 0) await insertChunks(executor, plain, cols.length, false);
      return;
    }
    await insertChunks(executor, values, cols.length, keyed);
  };

  const insertChunks = async (
    executor: AnyKysely,
    values: Record<string, unknown>[],
    width: number,
    keyed: boolean,
  ) => {
    const size = Math.max(1, Math.floor(maxParameters / width));
    for (let i = 0; i < values.length; i += size) {
      let q = executor.insertInto(tableName).values(values.slice(i, i + size));
      if (keyed) {
        q =
          provider === "mysql"
            ? // A no-op update: MySQL keeps the stored row. Only the id and the idempotency key are unique.
              q.onDuplicateKeyUpdate({ [col("id")]: sql.ref(col("id")) })
            : // DO NOTHING doesn't abort a Postgres transaction the way a unique violation would.
              q.onConflict((oc: AnyKysely) => oc.column(col("idempotencyKey")).doNothing());
      }
      await q.execute();
    }
  };

  return createAdapter({
    id: "kysely",
    tableName,
    ...(options.fields ? { fields: options.fields } : {}),
    maxParameters,
    supportsJSON: jsonType,
    readsJSONAsText: true,
    async insert(rows, { tx }) {
      if (tx !== undefined) return insertEvents(tx, rows);
      const width = eventColumns().length;
      // More than one statement: keep them in one transaction, so the call stays all or nothing.
      if (rows.length * width > maxParameters || provider === "mssql") {
        if (rows.length > 1) return db.transaction().execute((trx: AnyKysely) => insertEvents(trx, rows));
      }
      return insertEvents(db, rows);
    },
    async getByIdempotencyKeys(keys, { tx }) {
      return readEvents(selectEvents(tx ?? db).where(col("idempotencyKey"), "in", keys));
    },
    async query(q) {
      let qb = selectEvents(db);
      const at = (d: Date) => toDb(d, "date");
      if (q.targetType !== undefined) qb = qb.where(col("targetType"), "=", q.targetType);
      if (q.targetId !== undefined) qb = qb.where(col("targetId"), "=", q.targetId);
      if (q.actorType !== undefined) qb = qb.where(col("actorType"), "=", q.actorType);
      if (q.actorId !== undefined) qb = qb.where(col("actorId"), "=", q.actorId);
      if (q.actions !== undefined) qb = qb.where(col("action"), "in", q.actions);
      if (q.organizationId !== undefined) qb = qb.where(col("organizationId"), "=", q.organizationId);
      if (q.traceId !== undefined) qb = qb.where(col("traceId"), "=", q.traceId);
      if (q.onBehalfOf !== undefined) qb = qb.where(col("onBehalfOf"), "=", q.onBehalfOf);
      if (q.outcome !== undefined) qb = qb.where(col("outcome"), "=", q.outcome);
      if (q.search !== undefined) {
        const pattern = searchPattern(q.search);
        qb = qb.where((eb: AnyKysely) =>
          eb.or(SEARCH_FIELDS.map((f) => sql<boolean>`lower(${sql.ref(col(f))}) like lower(${pattern}) escape '!'`)),
        );
      }
      if (q.from !== undefined) qb = qb.where(col("occurredAt"), ">=", at(q.from));
      if (q.to !== undefined) qb = qb.where(col("occurredAt"), "<", at(q.to));
      if (q.cursor !== undefined) {
        // The id holds the event time, so this lets the database use the time indexes.
        qb = qb.where(col("occurredAt"), "<=", at(new Date(idTimestamp(q.cursor)))).where(col("id"), "<", q.cursor);
      }
      const ids = readById(q);
      if (ids?.from !== undefined) qb = qb.where(col("id"), ">=", ids.from);
      if (ids?.before !== undefined) qb = qb.where(col("id"), "<", ids.before);
      if (!ids) qb = qb.orderBy(col("occurredAt"), "desc");
      return readEvents(limited(qb.orderBy(col("id"), "desc"), q.limit));
    },
    async get(id) {
      const rows = await readEvents(limited(selectEvents(db).where(col("id"), "=", id), 1));
      return rows[0] ?? null;
    },
    async deleteEvents(ids) {
      const result = await db.deleteFrom(tableName).where(col("id"), "in", ids).executeTakeFirst();
      return Number(result?.numDeletedRows ?? ids.length);
    },
    configure(next) {
      schema = next;
      columnsOf = undefined;
    },
    async readAfter({ after, limit }) {
      let qb = selectEvents(db);
      // By id alone: a time bound would leave out a row whose time isn't the one in its id, so verify() would never see it.
      if (after !== undefined) qb = qb.where(col("id"), ">", after);
      return readEvents(limited(qb.orderBy(col("id"), "asc"), limit));
    },
    async getRow(name, key, { tx }) {
      const { def, columns } = tableColumns(name);
      const rows = await limited(
        (tx ?? db).selectFrom(name).select(selection(columns)).where(tableCol(def, def.primaryKey), "=", key),
        1,
      ).execute();
      return rows[0] ? fromDb(rows[0], columns) : null;
    },
    async readRows(name, { after, limit, order }) {
      const { def, columns } = tableColumns(name);
      const key = tableCol(def, def.primaryKey);
      const newestFirst = order === "desc";
      let qb = db.selectFrom(name).select(selection(columns));
      if (after !== undefined) qb = qb.where(key, newestFirst ? "<" : ">", after);
      const rows = await limited(qb.orderBy(key, newestFirst ? "desc" : "asc"), limit).execute();
      return rows.map((r: Record<string, unknown>) => fromDb(r, columns));
    },
    async insertRow(name, row, { tx }) {
      const { def, columns } = tableColumns(name);
      const values = toColumns(row, columns);
      const key = tableCol(def, def.primaryKey);
      if (provider === "mssql") {
        await insertUnlessStored(tx ?? db, name, values, key);
        return;
      }
      let q = (tx ?? db).insertInto(name).values(values);
      // A no-op update keeps the stored row on MySQL; the append-only guard allows it, because nothing changes.
      q =
        provider === "mysql"
          ? q.onDuplicateKeyUpdate({ [key]: sql.ref(key) })
          : q.onConflict((oc: AnyKysely) => oc.column(key).doNothing());
      await q.execute();
    },
    async upsertRow(name, row) {
      const { def, columns } = tableColumns(name);
      const values = toColumns(row, columns);
      const key = tableCol(def, def.primaryKey);
      const { [key]: keyValue, ...rest } = values;
      if (provider === "mssql") {
        // No ON CONFLICT: update, and insert when there was nothing to update.
        const updated = await db.updateTable(name).set(rest).where(key, "=", keyValue).executeTakeFirst();
        if (Number(updated?.numUpdatedRows ?? 0) > 0) return;
        try {
          await db.insertInto(name).values(values).execute();
        } catch (error) {
          if (!isDuplicateKey(error)) throw error;
          await db.updateTable(name).set(rest).where(key, "=", keyValue).execute();
        }
        return;
      }
      const q = db.insertInto(name).values(values);
      await (provider === "mysql"
        ? q.onDuplicateKeyUpdate(rest)
        : q.onConflict((oc: AnyKysely) => oc.column(key).doUpdateSet(rest))
      ).execute();
    },
    async updateRow(name, key, values, { where }) {
      const { def, columns } = tableColumns(name);
      const set = toColumns(
        values,
        columns.filter(([field]) => field in values),
      );
      const result = await db
        .updateTable(name)
        .set(set)
        .where(tableCol(def, def.primaryKey), "=", key)
        .where(tableCol(def, where.field), where.equals === null ? "is" : "=", where.equals)
        .executeTakeFirst();
      return Number(result?.numUpdatedRows ?? 0) > 0;
    },
    async deleteRow(name, key, { where }) {
      const { def } = tableColumns(name);
      const result = await db
        .deleteFrom(name)
        .where(tableCol(def, def.primaryKey), "=", key)
        .where(tableCol(def, where.field), where.equals === null ? "is" : "=", where.equals)
        .executeTakeFirst();
      return Number(result?.numDeletedRows ?? 0) > 0;
    },
    schema: {
      generate: ({ tableName: name }) =>
        generateKyselySchema({
          provider,
          tableName: name,
          schema: schema as Partial<OpentrailSchema>,
          ...(options.fields ? { fields: options.fields } : {}),
        }),
      provider,
      migrate: async () => {
        return migrationPlan(db, { provider, tableName, schema, sql, fields: options.fields });
      },
    },
  });
}
