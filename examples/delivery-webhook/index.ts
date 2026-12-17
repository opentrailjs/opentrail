// Step 3 check: events reach a webhook only after their transaction commits,
// each one once, and a receiver that was down catches up without losing any.
// Runs on SQLite in memory, with a local receiver:
//   pnpm --filter @opentrail/example-delivery-webhook start
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createClient } from "@libsql/client";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { opentrail, opentrailSchema } from "opentrail";
import { auditTable, drizzleAdapter, pluginTable } from "opentrail/drizzle";
import { generateWebhookSecret, verifyWebhook, webhookSink } from "opentrail/webhook";

// A Standard Webhooks secret. In an app, make one once and keep it in an environment variable.
const SECRET = generateWebhookSecret();

// The receiver: checks the signature and skips ids it has already stored.
let down = true;
const stored = new Map<string, string>();
let requests = 0;
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", async () => {
    requests++;
    if (down) {
      res.writeHead(503).end();
      return;
    }
    const payload = await verifyWebhook(body, req.headers, { secret: SECRET });
    if (!payload) {
      res.writeHead(401).end();
      return;
    }
    for (const event of payload.events) if (!stored.has(event.id)) stored.set(event.id, event.action);
    res.writeHead(204).end();
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/opentrail`;

const plugins = [webhookSink({ url, secret: SECRET, batchSize: 2, retry: { base: 0 } })];

// The tables the CLI writes with `opentrail generate --provider sqlite`, from the app's config.
const schema = opentrailSchema({ plugins });
const tables = {
  auditEvent: auditTable("sqlite", "audit_event", schema.fields),
  auditDelivery: pluginTable("sqlite", "audit_delivery", schema.tables.audit_delivery),
};
const client = createClient({ url: ":memory:" });
const db = drizzle({ client });
const kit = await import("drizzle-kit/api");
for (const statement of await kit.generateSQLiteMigration(
  await kit.generateSQLiteDrizzleJson({}),
  await kit.generateSQLiteDrizzleJson(tables),
)) {
  await db.run(sql.raw(statement));
}

const audit = opentrail({ database: drizzleAdapter(db), plugins, logger: { warn: () => {} } });

// 1. Two committed events, and one in a transaction that rolls back.
await audit.log({ action: "invoice.created", target: { type: "invoice", id: "inv_1" } });
await db
  .transaction(async (tx) => {
    await audit.log({ action: "invoice.deleted", target: { type: "invoice", id: "inv_1" } }, { tx });
    throw new Error("roll back");
  })
  .catch(() => {});
await audit.log({ action: "invoice.sent", target: { type: "invoice", id: "inv_1" } });

// 2. The receiver is down: nothing is lost, the mark stays put.
const failed = await audit.deliver();
assert.ok(failed.sinks[0]?.error, "the down receiver fails the batch");
assert.equal(stored.size, 0);
const [mark] = await db.select().from(tables.auditDelivery);
assert.equal(mark?.attempts, 1);
console.log(`Receiver down: try 1 failed, "${mark?.lastError}". The sink will try again.`);

// 3. More events while it is down, then it comes back and the sink catches up.
await audit.log({ action: "invoice.paid", target: { type: "invoice", id: "inv_1" } });
down = false;
const report = await audit.deliver({ force: true });
assert.deepEqual(report.sinks[0], { id: "webhook", sent: 3, caughtUp: true });
assert.deepEqual([...stored.values()], ["invoice.created", "invoice.sent", "invoice.paid"]);
assert.ok(!stored.has("invoice.deleted"), "a rolled back event never goes out");

// 4. A worker keeps it going: a new event arrives within one interval, and nothing is sent twice.
const worker = audit.startDelivery({ every: 50 });
await audit.log({ action: "invoice.archived", target: { type: "invoice", id: "inv_1" } });
const until = Date.now() + 5000;
while (stored.size < 4 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
await worker.stop();
assert.equal(stored.size, 4);
assert.equal((await audit.deliver()).sinks[0]?.sent, 0);

console.log(`Delivered ${stored.size} events in ${requests} requests; the rolled back one never left the database.`);
client.close();
server.close();
