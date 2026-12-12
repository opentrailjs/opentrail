import { and, desc, eq, gte, inArray, lt, lte, type SQL } from "drizzle-orm";
import { type AdapterOptions, createAdapter, idTimestamp, type OpentrailAdapter, OpentrailError } from "../index";
import { type AnyDrizzle, detectProvider } from "./dialect";
import { generateDrizzleSchema } from "./generate";
import { auditTable, type DrizzleProvider } from "./schema";

export interface DrizzleAdapterOptions extends AdapterOptions {
  /** `"pg"`, `"mysql"` or `"sqlite"`. Read from the database when left out. */
  provider?: DrizzleProvider;
}

const TABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Stores Opentrail events with Drizzle, in Postgres, MySQL or SQLite.
 * Create the table first with `npx opentrail generate` and a drizzle-kit migration.
 *
 * ```ts
 * export const audit = opentrail({ database: drizzleAdapter(db, { provider: "pg" }) });
 * ```
 */
export function drizzleAdapter(db: AnyDrizzle, options: DrizzleAdapterOptions = {}): OpentrailAdapter {
  const provider = detectProvider(db, options.provider);
  const tableName = options.tableName ?? "audit_event";
  if (!TABLE_NAME_PATTERN.test(tableName)) {
    throw new OpentrailError("CONFIG", `Invalid table name "${tableName}". Use letters, digits and underscores.`);
  }
  // One shape for all three tables: they share column keys, only the column types differ.
  const table = auditTable(provider, tableName) as ReturnType<typeof auditTable> & Record<string, AnyDrizzle>;

  return createAdapter({
    id: "drizzle",
    tableName,
    async insert(rows, { tx }) {
      await (tx ?? db).insert(table).values(rows);
    },
    async query(q) {
      const where: (SQL | undefined)[] = [];
      if (q.targetType !== undefined) where.push(eq(table.targetType, q.targetType));
      if (q.targetId !== undefined) where.push(eq(table.targetId, q.targetId));
      if (q.actorType !== undefined) where.push(eq(table.actorType, q.actorType));
      if (q.actorId !== undefined) where.push(eq(table.actorId, q.actorId));
      if (q.actions !== undefined) where.push(inArray(table.action, q.actions));
      if (q.organizationId !== undefined) where.push(eq(table.organizationId, q.organizationId));
      if (q.from !== undefined) where.push(gte(table.occurredAt, q.from));
      if (q.to !== undefined) where.push(lt(table.occurredAt, q.to));
      if (q.cursor !== undefined) {
        // The id holds the event time, so this lets the database use the time indexes.
        where.push(lte(table.occurredAt, new Date(idTimestamp(q.cursor))));
        where.push(lt(table.id, q.cursor));
      }
      return db
        .select()
        .from(table)
        .where(and(...where))
        .orderBy(desc(table.occurredAt), desc(table.id))
        .limit(q.limit);
    },
    async get(id) {
      const rows = await db.select().from(table).where(eq(table.id, id)).limit(1);
      return rows[0] ?? null;
    },
    schema: {
      generate: ({ tableName: name }) => generateDrizzleSchema({ provider, tableName: name }),
    },
  });
}
