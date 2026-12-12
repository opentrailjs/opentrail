import {
  type AdapterOptions,
  type AdapterRow,
  createAdapter,
  idTimestamp,
  type OpentrailAdapter,
  OpentrailError,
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

  return createAdapter({
    id: "prisma",
    tableName: options.tableName ?? "audit_event",
    async insert(rows, { tx }) {
      const data = rows.map((row) => {
        const out: Record<string, unknown> = { ...row };
        // Prisma refuses a plain null for a Json field; leaving it out stores NULL.
        for (const f of JSON_FIELDS) if (out[f] === null) delete out[f];
        return out;
      });
      await delegate(tx ?? prisma).createMany({ data });
    },
    async query(q) {
      const and: Record<string, unknown>[] = [];
      if (q.targetType !== undefined) and.push({ targetType: q.targetType });
      if (q.targetId !== undefined) and.push({ targetId: q.targetId });
      if (q.actorType !== undefined) and.push({ actorType: q.actorType });
      if (q.actorId !== undefined) and.push({ actorId: q.actorId });
      if (q.actions !== undefined) and.push({ action: { in: q.actions } });
      if (q.organizationId !== undefined) and.push({ organizationId: q.organizationId });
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
    schema: {
      generate: ({ tableName }) => {
        const provider = readProvider(prisma);
        if (!provider) throw new OpentrailError("CONFIG", "Couldn't tell which database the Prisma client uses.");
        return generatePrismaModel({ provider, tableName, modelName: model });
      },
    },
  });
}
