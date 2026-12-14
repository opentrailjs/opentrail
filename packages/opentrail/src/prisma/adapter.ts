import {
  type AdapterOptions,
  type AdapterRow,
  createAdapter,
  idTimestamp,
  type OpentrailAdapter,
  OpentrailError,
  type OpentrailSchema,
  SEARCH_FIELDS,
  type TableDef,
} from "../index";
import { type AnyPrisma, delegateName, readProvider } from "./client";
import { generatePrismaModel, modelNameFor } from "./generate";

export interface PrismaAdapterOptions extends AdapterOptions {
  /**
   * The Prisma model that holds the events. Default `AuditEvent`, or the
   * table name in PascalCase when you set `tableName` (`team_audit` becomes `TeamAudit`).
   */
  model?: string;
}

const JSON_FIELDS = ["changes", "context", "metadata"] as const;

const hasKey = (row: Record<string, unknown>) => row.idempotencyKey !== null && row.idempotencyKey !== undefined;

/** Prisma's error for a unique constraint. */
const isUniqueViolation = (error: unknown) => (error as { code?: unknown } | null)?.code === "P2002";
const MODEL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;

/**
 * Stores Opentrail events with Prisma, in Postgres, MySQL or SQLite.
 * Add the model first with `npx opentrail generate --adapter prisma` and a migration.
 *
 * ```ts
 * export const audit = opentrail({ database: prismaAdapter(prisma) });
 * ```
 */
export function prismaAdapter(prisma: AnyPrisma, options: PrismaAdapterOptions = {}): OpentrailAdapter {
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
        `The Prisma client has no "${model}" model. Add it with \`npx opentrail generate --adapter prisma\`, ` +
          "then run `prisma generate`.",
      );
    }
    return d;
  };
  // Fail at startup, not on the first event.
  delegate(prisma);

  let schema: OpentrailSchema = { fields: {}, tables: {} };
  let jsonFields: string[] = [...JSON_FIELDS];
  const pluginTable = (table: string, client: AnyPrisma = prisma): { d: AnyPrisma; def: TableDef } => {
    const def = schema.tables[table];
    if (!def) throw new OpentrailError("CONFIG", `No plugin adds a table named "${table}".`);
    const name = modelNameFor(table);
    const d = client?.[delegateName(name)];
    if (!d || typeof d.findUnique !== "function") {
      throw new OpentrailError(
        "CONFIG",
        `The Prisma client has no "${name}" model for the "${table}" table. Add it with ` +
          "`npx opentrail generate --adapter prisma --config <file>`, then run `prisma generate`.",
      );
    }
    return { d, def };
  };

  return createAdapter({
    id: "prisma",
    tableName: options.tableName ?? "audit_event",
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
      const provider = readProvider(prisma);
      if (provider === "pg" || provider === "mysql") {
        // ON CONFLICT DO NOTHING / INSERT IGNORE under the hood: a repeat never aborts the caller's transaction.
        await d.createMany({ data, skipDuplicates: true });
        return;
      }
      // SQLite has no skipDuplicates: leave out keys that are stored or repeated, and try once more if another write won.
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
      if (q.outcome !== undefined) and.push({ outcome: q.outcome });
      if (q.search !== undefined) {
        // Prisma passes % and _ to LIKE as they are. Postgres and MySQL treat a backslash before them
        // as "this character itself"; SQLite has no such default, so there they still match any text.
        const provider = readProvider(prisma);
        const text = provider === "sqlite" ? q.search : q.search.replace(/[\\%_]/g, "\\$&");
        // Postgres compares case by case unless told otherwise; MySQL's and SQLite's LIKE already ignore case.
        const contains = provider === "pg" ? { contains: text, mode: "insensitive" } : { contains: text };
        and.push({ OR: SEARCH_FIELDS.map((f) => ({ [f]: contains })) });
      }
      if (q.from !== undefined) and.push({ occurredAt: { gte: q.from } });
      if (q.to !== undefined) and.push({ occurredAt: { lt: q.to } });
      if (q.cursor !== undefined) {
        // The id holds the event time, so this lets the database use the time indexes.
        and.push({ occurredAt: { lte: new Date(idTimestamp(q.cursor)) } });
        and.push({ id: { lt: q.cursor } });
      }
      return (await delegate(prisma).findMany({
        where: and.length > 0 ? { AND: and } : {},
        orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
        take: q.limit,
      })) as AdapterRow[];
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
      const where =
        after === undefined
          ? {}
          : // The time bound lets the database start from the time indexes as well as the primary key.
            { AND: [{ occurredAt: { gte: new Date(idTimestamp(after)) } }, { id: { gt: after } }] };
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
      const provider = readProvider(prisma);
      if (provider === "pg" || provider === "mysql") {
        await d.createMany({ data: [data], skipDuplicates: true });
        return;
      }
      try {
        await d.create({ data });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    },
    async upsertRow(table, row) {
      const { d, def } = pluginTable(table);
      const data: Record<string, unknown> = { ...row };
      // Prisma refuses a plain null for a Json field. Leaving it out stores NULL on create and keeps the old value on update.
      for (const [field, f] of Object.entries(def.fields)) {
        if (f.type === "json" && (data[field] === null || data[field] === undefined)) delete data[field];
      }
      const { [def.primaryKey]: _key, ...update } = data;
      await d.upsert({ where: { [def.primaryKey]: row[def.primaryKey] }, create: data, update });
    },
    schema: {
      generate: ({ tableName }) => {
        const provider = readProvider(prisma);
        if (!provider) throw new OpentrailError("CONFIG", "Couldn't tell which database the Prisma client uses.");
        return generatePrismaModel({ provider, tableName, modelName: model, schema });
      },
    },
  });
}
