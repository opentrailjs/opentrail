// Give yourself a raise in the database, delete the evidence, and get caught.
// It uses SQLite in memory, so you need no database. To run it on its own, save this
// file as raise.mts in a new folder, then:
//   npm init -y
//   npm install opentrail drizzle-orm drizzle-kit @libsql/client
//   node raise.mts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createClient } from "@libsql/client";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { formatEvent, opentrail, opentrailSchema } from "opentrail";
import { auditTable, drizzleAdapter, pluginTable, withAudit } from "opentrail/drizzle";

const employees = sqliteTable("employees", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  salary: integer("salary").notNull(),
});

const client = createClient({ url: ":memory:" });
const db = drizzle({ client });

// The whole setup: an audit log with signed checkpoints, and a db that records changes to `employees`.
const audit = opentrail({
  database: drizzleAdapter(db),
  secret: "only-for-this-example-use-npx-opentrail-secret",
  checkpoints: { delay: 0 }, // sign at once. By default an event is signed when it is 5 minutes old
});
const auditedDb = withAudit(db, audit, { schema: { employees }, tables: { employees: true } });

// In an app, `npx opentrail generate` and your migrations make these tables.
const schema = opentrailSchema({ checkpoints: {} });
const kit = await import("drizzle-kit/api");
for (const statement of await kit.generateSQLiteMigration(
  await kit.generateSQLiteDrizzleJson({}),
  await kit.generateSQLiteDrizzleJson({
    employees,
    auditEvent: auditTable("sqlite", "audit_event", schema.fields),
    auditCheckpoint: pluginTable("sqlite", "audit_checkpoint", schema.tables.audit_checkpoint),
  }),
)) {
  await db.run(sql.raw(statement));
}
await db.insert(employees).values({ id: "emp_7", name: "Abebe", salary: 4000 });

const say = (text: string) => console.log(`\n${text}`);

say("1. I give myself a raise.");
const me = { type: "user", id: "emp_7", name: "Abebe" } as const;
await audit.withContext({ actor: me }, () =>
  auditedDb.update(employees).set({ salary: 9000 }).where(eq(employees.id, "emp_7")),
);
const { events } = await audit.query();
for (const event of events) console.log(`   The log: ${formatEvent(event)}`);
await audit.checkpoint(); // your scheduled job signs the log

say("2. I delete the evidence, straight in the database.");
const { rowsAffected } = await client.execute("DELETE FROM audit_event WHERE target_id = 'emp_7'");
console.log(`   DELETE FROM audit_event ... ${rowsAffected} row gone`);
console.log(`   The log: ${(await audit.query()).events.length} events`);

say("3. Someone runs `npx opentrail verify`.");
const result = await audit.verify();
assert.equal(result.ok, false, "the deleted event is noticed");
console.log(`   ${result.problem?.message}`);

say("4. With the guard on, I can't even delete it.");
await audit.log({ action: "employee.updated", actor: me, target: { type: "employee", id: "emp_7" } });
// The same as `npx opentrail guard --provider sqlite --output -`. In an app, its triggers go in a migration.
const cli = fileURLToPath(new URL("cli.mjs", import.meta.resolve("opentrail")));
const guard = execFileSync(process.execPath, [cli, "guard", "--provider", "sqlite", "--output", "-"], {
  encoding: "utf8",
});
await client.executeMultiple(guard);
await assert.rejects(client.execute("DELETE FROM audit_event"), (error: Error) => {
  console.log(`   ${error.message}`);
  return /append-only/.test(error.message);
});
