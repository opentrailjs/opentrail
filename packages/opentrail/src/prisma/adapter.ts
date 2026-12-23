// The browser runtime: it holds Prisma's null values without loading the query engine or Node modules.
import * as prismaRuntime from "@prisma/client/runtime/index-browser";
import { loadingForCli } from "../cli-loading";
import { readById } from "../feed-order";
import {
  type AdapterOptions,
  type AdapterRow,
  createAdapter,
  idTimestamp,
  minIdAt,
  type NormalizedQuery,
  type OpentrailAdapter,
  OpentrailError,
  type OpentrailSchema,
  SEARCH_FIELDS,
  type TableDef,
} from "../index";
import { type AnyPrisma, delegateName, primaryOf, readProvider } from "./client";
import { type GenerateProvider, generatePrismaModel, MODEL_NAME_PATTERN, modelNameFor } from "./generate";

export interface PrismaAdapterOptions extends AdapterOptions {
  /**
   * The Prisma model that holds the events. Default `AuditEvent`, or the
   * table name in PascalCase when you set `tableName` (`team_audit` becomes `TeamAudit`).
   */
  model?: string;
  /**
   * `"pg"`, `"mysql"` or `"sqlite"`. Read from the Prisma client when left
   * out; pass it when Opentrail can't tell (it says so at startup).
   */
  provider?: GenerateProvider;
}

const JSON_FIELDS = ["changes", "context", "metadata"] as const;

const hasKey = (row: Record<string, unknown>) => row.idempotencyKey !== null && row.idempotencyKey !== undefined;

/** Prisma's error for a unique constraint. */
const isUniqueViolation = (error: unknown) => (error as { code?: unknown } | null)?.code === "P2002";

const quoteName = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * The SQLite query for the ids of one page of a search. Prisma can't add the
 * `ESCAPE` that makes `%` and `_` plain characters there, so this is SQL.
 * It pages by id: core keeps `occurredAt` equal to the time in the id, so
 * the id orders events as `occurredAt` does, and bounds them the same way.
 * SQLite's `LIKE` ignores the case of ASCII letters, as Prisma's `contains` does.
 */
function sqliteSearch(
  table: string,
  column: (field: string) => string,
  q: NormalizedQuery,
): { sql: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  const equal = (field: string, value: string | undefined) => {
    if (value === undefined) return;
    where.push(`${column(field)} = ?`);
    params.push(value);
  };
  equal("targetType", q.targetType);
  equal("targetId", q.targetId);
  equal("actorType", q.actorType);
  equal("actorId", q.actorId);
  equal("organizationId", q.organizationId);
  equal("traceId", q.traceId);
  equal("onBehalfOf", q.onBehalfOf);
  equal("outcome", q.outcome);
  if (q.actions !== undefined) {
    where.push(q.actions.length === 0 ? "0 = 1" : `${column("action")} IN (${q.actions.map(() => "?").join(", ")})`);
    params.push(...q.actions);
  }
  const pattern = `%${(q.search as string).replace(/[!%_]/g, "!$&")}%`;
  where.push(`(${SEARCH_FIELDS.map((f) => `${column(f)} LIKE ? ESCAPE '!'`).join(" OR ")})`);
  params.push(...SEARCH_FIELDS.map(() => pattern));
  const id = column("id");
  if (q.from !== undefined) {
    where.push(`${id} >= ?`);
    params.push(minIdAt(q.from.getTime()));
  }
  if (q.to !== undefined) {
    where.push(`${id} < ?`);
    params.push(minIdAt(q.to.getTime()));
  }
  if (q.cursor !== undefined) {
    where.push(`${id} < ?`);
    params.push(q.cursor);
  }
  params.push(q.limit);
  return {
    sql: `SELECT ${id} AS "id" FROM ${table} WHERE ${where.join(" AND ")} ORDER BY ${id} DESC LIMIT ?`,
    params,
  };
}

/** The database the client was generated for: given, or read from the client. */
function prismaProvider(prisma: AnyPrisma, given: GenerateProvider | undefined): GenerateProvider {
  const found = readProvider(prisma);
  if (given !== undefined && given !== "pg" && given !== "mysql" && given !== "sqlite") {
    throw new OpentrailError("CONFIG", `Unknown provider "${String(given)}". Use "pg", "mysql" or "sqlite".`);
  }
  if (given && found && given !== found) {
    throw new OpentrailError("CONFIG", `provider is "${given}", but the Prisma client is for ${found}.`);
  }
  const provider = given ?? found;
  if (!provider) {
    throw new OpentrailError(
      "CONFIG",
      'Couldn\'t tell which database the Prisma client uses. Pass it: prismaAdapter(prisma, { provider: "pg" }) (or "mysql", "sqlite").',
    );
  }
  return provider;
}

/**
 * Stores Opentrail events with Prisma, in Postgres, MySQL or SQLite.
 * Add the model first with `npx opentrail generate --adapter prisma` and a migration.
 *
 * ```ts
 * export const audit = opentrail({ database: prismaAdapter(prisma) });
 * ```
 */
export function prismaAdapter(client: AnyPrisma, options: PrismaAdapterOptions = {}): OpentrailAdapter {
  const prisma = primaryOf(client);
  const model = options.model ?? (options.tableName ? modelNameFor(options.tableName) : "AuditEvent");
  if (!MODEL_NAME_PATTERN.test(model)) {
    throw new OpentrailError("CONFIG", `Invalid model name "${model}".`);
  }
  const key = delegateName(model);
  const delegate = (client: AnyPrisma) => {
    const d = client?.[key];
    if (!d || typeof d.findMany !== "function") {
      throw new OpentrailError(
        "CONFIG",
        `The Prisma client has no "${model}" model. Add it with \`npx opentrail generate\`, ` +
          "then run `prisma migrate dev` and `prisma generate`.",
      );
    }
    return d;
  };
  // Fail at startup, not on the first event. Not while the CLI loads the config: `opentrail generate`
  // loads it to write the model, so the model can't be there yet. Each use still checks.
  if (!loadingForCli()) delegate(prisma);
  const provider = prismaProvider(prisma, options.provider);
  /** The events table and a column, as the database names them. */
  const sqlNames = () => {
    const m = prisma?._runtimeDataModel?.models?.[model] as
      | { dbName?: string | null; fields?: { name: string; dbName?: string | null }[] }
      | undefined;
    if (!m?.fields) {
      throw new OpentrailError(
        "CONFIG",
        `Couldn't read the column names of the "${model}" model from the Prisma client.`,
      );
    }
    const fields = m.fields;
    return {
      table: quoteName(m.dbName ?? model),
      column: (field: string) => quoteName(fields.find((f) => f.name === field)?.dbName ?? field),
    };
  };

  let schema: OpentrailSchema = { fields: {}, tables: {} };
  let jsonFields: string[] = [...JSON_FIELDS];
  /** Prisma's value for a NULL Json column. Every runtime of a client shares it. */
  const dbNull = (): unknown => {
    const value = (prismaRuntime as { DbNull?: unknown }).DbNull;
    if (value === undefined)
      throw new OpentrailError("CONFIG", "This version of @prisma/client has no DbNull. Use Prisma 7 or later.");
    return value;
  };
  const pluginTable = (table: string, client: AnyPrisma = prisma): { d: AnyPrisma; def: TableDef } => {
    const def = schema.tables[table];
    if (!def) throw new OpentrailError("CONFIG", `No plugin adds a table named "${table}".`);
    const name = modelNameFor(table);
    const d = client?.[delegateName(name)];
    if (!d || typeof d.findUnique !== "function") {
      throw new OpentrailError(
        "CONFIG",
        `The Prisma client has no "${name}" model for the "${table}" table. Add it with ` +
          "`npx opentrail generate`, then run `prisma migrate dev` and `prisma generate`.",
      );
    }
    return { d, def };
  };

  return createAdapter({
    id: "prisma",
    tableName: options.tableName ?? "audit_event",
    // Prisma reads and writes through the model, whose @map names the columns: `fields` is for
    // `opentrail generate`, which writes those @map lines, and for the guard.
    ...(options.fields ? { fields: options.fields } : {}),
    ...(options.maxParameters !== undefined ? { maxParameters: options.maxParameters } : {}),
    async insert(rows, { tx }) {
      const data = rows.map((row) => {
        const out: Record<string, unknown> = { ...row };
        // Prisma refuses a plain null for a Json field; leaving it out stores NULL.
        for (const f of jsonFields) if (out[f] === null || out[f] === undefined) delete out[f];
        return out;
      });
      const d = delegate(tx ?? prisma);
      if (!data.some(hasKey)) {
        await d.createMany({ data });
        return;
      }
      if (provider === "pg") {
        // ON CONFLICT DO NOTHING under the hood: a repeat never aborts the caller's transaction.
        await d.createMany({ data, skipDuplicates: true });
        return;
      }
      // SQLite has no skipDuplicates, and MySQL's is INSERT IGNORE, which also turns other errors, such as a
      // value cut short, into warnings. Both undo only the statement that hits a repeated key, not the
      // caller's transaction: leave out keys that are stored or repeated, and try once more if another write won.
      const fresh = async () => {
        const keys = [...new Set(data.filter(hasKey).map((r) => r.idempotencyKey as string))];
        const stored = await d.findMany({ where: { idempotencyKey: { in: keys } }, select: { idempotencyKey: true } });
        const seen = new Set<unknown>(stored.map((r: { idempotencyKey: string }) => r.idempotencyKey));
        return data.filter((r) => {
          if (!hasKey(r)) return true;
          if (seen.has(r.idempotencyKey)) return false;
          seen.add(r.idempotencyKey);
          return true;
        });
      };
      for (let attempt = 0; ; attempt++) {
        const rows = await fresh();
        if (rows.length === 0) return;
        try {
          await d.createMany({ data: rows });
          return;
        } catch (error) {
          if (attempt > 0 || !isUniqueViolation(error)) throw error;
        }
      }
    },
    async getByIdempotencyKeys(keys, { tx }) {
      return (await delegate(tx ?? prisma).findMany({ where: { idempotencyKey: { in: keys } } })) as AdapterRow[];
    },
    async query(q) {
      const and: Record<string, unknown>[] = [];
      if (q.targetType !== undefined) and.push({ targetType: q.targetType });
      if (q.targetId !== undefined) and.push({ targetId: q.targetId });
      if (q.actorType !== undefined) and.push({ actorType: q.actorType });
      if (q.actorId !== undefined) and.push({ actorId: q.actorId });
      if (q.actions !== undefined) and.push({ action: { in: q.actions } });
      if (q.organizationId !== undefined) and.push({ organizationId: q.organizationId });
      if (q.traceId !== undefined) and.push({ traceId: q.traceId });
      if (q.onBehalfOf !== undefined) and.push({ onBehalfOf: q.onBehalfOf });
      if (q.outcome !== undefined) and.push({ outcome: q.outcome });
      if (q.search !== undefined) {
        if (provider === "sqlite") {
          // SQLite's LIKE has no escape character unless the query names one, which Prisma can't.
          const { table, column } = sqlNames();
          const { sql, params } = sqliteSearch(table, column, q);
          const ids = ((await prisma.$queryRawUnsafe(sql, ...params)) as { id: string }[]).map((r) => r.id);
          if (ids.length === 0) return [];
          return delegate(prisma).findMany({
            where: { id: { in: ids } },
            orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
          }) as Promise<AdapterRow[]>;
        }
        // Prisma passes % and _ to LIKE as they are: Postgres and MySQL read a backslash before them as "this character itself".
        const text = q.search.replace(/[\\%_]/g, "\\$&");
        // Postgres compares case by case unless told otherwise; MySQL's LIKE already ignores case.
        const contains = provider === "pg" ? { contains: text, mode: "insensitive" } : { contains: text };
        and.push({ OR: SEARCH_FIELDS.map((f) => ({ [f]: contains })) });
      }
      if (q.from !== undefined) and.push({ occurredAt: { gte: q.from } });
      if (q.to !== undefined) and.push({ occurredAt: { lt: q.to } });
      if (q.cursor !== undefined) {
        // The id holds the event time, so this lets the database use the time indexes.
        and.push({ occurredAt: { lte: new Date(idTimestamp(q.cursor)) } }, { id: { lt: q.cursor } });
      }
      const ids = readById(q);
      if (ids?.from !== undefined) and.push({ id: { gte: ids.from } });
      if (ids?.before !== undefined) and.push({ id: { lt: ids.before } });
      return delegate(prisma).findMany({
        where: and.length > 0 ? { AND: and } : {},
        orderBy: ids ? [{ id: "desc" }] : [{ occurredAt: "desc" }, { id: "desc" }],
        take: q.limit,
      }) as Promise<AdapterRow[]>;
    },
    async get(id) {
      return ((await delegate(prisma).findUnique({ where: { id } })) as AdapterRow | null) ?? null;
    },
    async deleteEvents(ids) {
      const { count } = await delegate(prisma).deleteMany({ where: { id: { in: ids } } });
      return Number(count);
    },
    configure(next) {
      schema = next;
      jsonFields = [
        ...JSON_FIELDS,
        ...Object.entries(next.fields)
          .filter(([, def]) => def.type === "json")
          .map(([field]) => field),
      ];
      // Fail at startup when a plugin table's model is missing.
      for (const table of Object.keys(next.tables)) pluginTable(table);
    },
    async readAfter({ after, limit }) {
      // By id alone: a time bound would leave out a row whose time isn't the one in its id, so verify() would never see it.
      const where = after === undefined ? {} : { id: { gt: after } };
      return (await delegate(prisma).findMany({ where, orderBy: { id: "asc" }, take: limit })) as AdapterRow[];
    },
    async getRow(table, key, { tx }) {
      const { d, def } = pluginTable(table, tx ?? prisma);
      return ((await d.findUnique({ where: { [def.primaryKey]: key } })) as Record<string, unknown> | null) ?? null;
    },
    async readRows(table, { after, limit, order }) {
      const { d, def } = pluginTable(table);
      const dir = order === "desc" ? "desc" : "asc";
      const where = after === undefined ? {} : { [def.primaryKey]: dir === "desc" ? { lt: after } : { gt: after } };
      return (await d.findMany({ where, orderBy: { [def.primaryKey]: dir }, take: limit })) as Record<
        string,
        unknown
      >[];
    },
    async insertRow(table, row, { tx }) {
      const { d, def } = pluginTable(table, tx ?? prisma);
      const data: Record<string, unknown> = { ...row };
      for (const [field, f] of Object.entries(def.fields)) {
        if (f.type === "json" && (data[field] === null || data[field] === undefined)) delete data[field];
      }
      if (provider === "pg") {
        await d.createMany({ data: [data], skipDuplicates: true });
        return;
      }
      // As in insert: no INSERT IGNORE on MySQL, and a repeated key undoes only this statement.
      try {
        await d.create({ data });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    },
    async upsertRow(table, row) {
      const { d, def } = pluginTable(table);
      const data: Record<string, unknown> = { ...row };
      // Prisma refuses a plain null for a Json field: DbNull stores NULL, on create and on update.
      // A field left out stays out: NULL on create, its old value on update, as with the other adapters.
      for (const [field, f] of Object.entries(def.fields)) {
        if (f.type !== "json") continue;
        if (data[field] === null) data[field] = dbNull();
        else if (data[field] === undefined) delete data[field];
      }
      const { [def.primaryKey]: _key, ...update } = data;
      // Where the database has no upsert Prisma can use, MySQL among them, Prisma reads, then creates
      // or updates. Two callers at once can both find no row, and the second create then fails on
      // the key. The row is there now, so trying again updates it.
      for (let attempt = 1; ; attempt++) {
        try {
          await d.upsert({ where: { [def.primaryKey]: row[def.primaryKey] }, create: data, update });
          return;
        } catch (error) {
          if (!isUniqueViolation(error) || attempt === 3) throw error;
        }
      }
    },
    async updateRow(table, key, values, { where }) {
      const { d, def } = pluginTable(table);
      const data: Record<string, unknown> = { ...values };
      // As in upsertRow: a null Json field is set with DbNull.
      for (const [field, f] of Object.entries(def.fields)) {
        if (f.type === "json" && data[field] === null) data[field] = dbNull();
      }
      const { count } = await d.updateMany({
        where: { [def.primaryKey]: key, [where.field]: where.equals },
        data,
      });
      return Number(count) > 0;
    },
    async deleteRow(table, key, { where }) {
      const { d, def } = pluginTable(table);
      const { count } = await d.deleteMany({ where: { [def.primaryKey]: key, [where.field]: where.equals } });
      return Number(count) > 0;
    },
    schema: {
      generate: ({ tableName }) =>
        generatePrismaModel({
          provider,
          tableName,
          modelName: model,
          schema,
          ...(options.fields ? { fields: options.fields } : {}),
        }),
      model,
      provider,
    },
  });
}
