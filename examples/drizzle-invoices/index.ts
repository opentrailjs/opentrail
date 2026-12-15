// Phase 2 check: updating an invoice records an event with the right before and
// after values, on SQLite always, and on Postgres and MySQL when their URLs are set:
//   OPENTRAIL_PG_URL=postgres://... OPENTRAIL_MYSQL_URL=mysql://... pnpm --filter @opentrail/example-drizzle-invoices start
// `docker compose up -d` in the repo root starts both databases.
import assert from "node:assert/strict";
import { eq, sql } from "drizzle-orm";
import { defineActions, opentrail } from "opentrail";
import { auditTable, type DrizzleProvider, drizzleAdapter, withAudit } from "opentrail/drizzle";
import { mysqlInvoices, pgInvoices, sqliteInvoices } from "./schema.ts";

const actions = defineActions({
  "invoice.created": { target: "invoice", message: "{actor} created invoice {target}" },
  "invoice.updated": { target: "invoice", message: "{actor} updated invoice {target}" },
  "invoice.deleted": { target: "invoice", message: "{actor} deleted invoice {target}" },
});

// The example runs the same code on three databases, whose Drizzle types differ.
// An app uses one database and keeps its own types.
// biome-ignore lint/suspicious/noExplicitAny: one code path for three Drizzle database types
type AnyDb = any;

async function connect(provider: DrizzleProvider) {
  if (provider === "pg") {
    const { Pool } = await import("pg");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const client = new Pool({ connectionString: process.env.OPENTRAIL_PG_URL });
    return { db: drizzle({ client }), invoices: pgInvoices, close: () => client.end() };
  }
  if (provider === "mysql") {
    const mysql = await import("mysql2/promise");
    const { drizzle } = await import("drizzle-orm/mysql2");
    // allowPublicKeyRetrieval is for the local test database only.
    const client = mysql.createPool({ uri: process.env.OPENTRAIL_MYSQL_URL as string, allowPublicKeyRetrieval: true });
    return { db: drizzle(client, { mode: "default" }), invoices: mysqlInvoices, close: () => client.end() };
  }
  const { createClient } = await import("@libsql/client");
  const { drizzle } = await import("drizzle-orm/libsql");
  const client = createClient({ url: ":memory:" });
  return { db: drizzle({ client }), invoices: sqliteInvoices, close: async () => client.close() };
}

/** Creates the tables with drizzle-kit, the way a migration would. */
async function migrate(provider: DrizzleProvider, db: AnyDb, tables: Record<string, unknown>) {
  const kit = await import("drizzle-kit/api");
  const statements =
    provider === "pg"
      ? await kit.generateMigration(kit.generateDrizzleJson({}), kit.generateDrizzleJson(tables))
      : provider === "mysql"
        ? await kit.generateMySQLMigration(
            await kit.generateMySQLDrizzleJson({}),
            await kit.generateMySQLDrizzleJson(tables),
          )
        : await kit.generateSQLiteMigration(
            await kit.generateSQLiteDrizzleJson({}),
            await kit.generateSQLiteDrizzleJson(tables),
          );
  const q = provider === "mysql" ? "`" : '"';
  const exec = (text: string) => (provider === "sqlite" ? db.run(sql.raw(text)) : db.execute(sql.raw(text)));
  for (const name of ["invoices", "audit_event"]) await exec(`DROP TABLE IF EXISTS ${q}${name}${q}`);
  for (const s of statements) await exec(s);
}

async function check(provider: DrizzleProvider) {
  const { db: raw, invoices, close } = await connect(provider);
  try {
    await migrate(provider, raw, { invoices, auditEvent: auditTable(provider) });

    // lib/audit.ts and lib/db.ts in an app:
    const audit = opentrail({ database: drizzleAdapter(raw, { provider }), actions });
    const db = withAudit(raw as AnyDb, audit, {
      tables: { invoices: { ignore: ["updatedAt"], name: (row) => String(row.number) } },
      // The app's schema: its foreign keys say which rows a delete removes in other tables.
      schema: { invoices },
    });

    // A request handler: who did it comes from the request context.
    await audit.withContext(
      { actor: { type: "user", id: "user_1", name: "Abebe" }, organizationId: "org_1" },
      async () => {
        await db.insert(invoices).values({ id: "inv_1", number: "INV-001", customer: "Selam PLC", amount: 100 });
        await db.transaction(async (tx: AnyDb) => {
          await tx
            .update(invoices)
            .set({ amount: 120, status: "sent", updatedAt: new Date() })
            .where(eq(invoices.id, "inv_1"));
        });
      },
    );

    const { events } = await audit.query({ target: { type: "invoice", id: "inv_1" } });
    const [updated, created] = events;
    assert.equal(created?.action, "invoice.created");
    assert.equal(updated?.action, "invoice.updated");
    assert.deepEqual(updated?.actor, { type: "user", id: "user_1", name: "Abebe" });
    assert.deepEqual(updated?.target, { type: "invoice", id: "inv_1", name: "INV-001" });
    assert.equal(updated?.organizationId, "org_1");
    assert.deepEqual(updated?.changes, {
      amount: { before: 100, after: 120 },
      status: { before: "draft", after: "sent" },
    });
    const line = Object.entries(updated?.changes ?? {})
      .map(([field, c]) => `${field} ${c.before} -> ${c.after}`)
      .join(", ");
    console.log(`${provider.padEnd(6)} ok: ${updated?.actor.name} updated ${updated?.target?.name} (${line})`);
  } finally {
    await close();
  }
}

const providers: DrizzleProvider[] = ["sqlite"];
if (process.env.OPENTRAIL_PG_URL) providers.push("pg");
else console.log("pg     skipped: set OPENTRAIL_PG_URL");
if (process.env.OPENTRAIL_MYSQL_URL) providers.push("mysql");
else console.log("mysql  skipped: set OPENTRAIL_MYSQL_URL");
for (const p of providers) await check(p);
