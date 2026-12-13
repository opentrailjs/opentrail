// Step 8 check: an Express app on Kysely, with no ORM. `opentrail migrate`
// creates the audit table, then the app records who changed which invoice.
// On SQLite always, and on Postgres, MySQL and SQL Server when their URLs are set:
//   OPENTRAIL_PG_URL=postgres://... OPENTRAIL_MYSQL_URL=mysql://... OPENTRAIL_MSSQL_URL=mssql://... pnpm --filter @opentrail/example-express-kysely start
// `docker compose up -d` in the repo root starts all three.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { Kysely } from "kysely";
import { opentrailExpress } from "opentrail/express";
import { createAudit } from "./audit.ts";
import type { DB, Provider } from "./db.ts";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "node_modules/opentrail/dist/cli.mjs");

type User = { id: string; name: string; organizationId: string };

/** The app: the session middleware, Opentrail's middleware and the routes. */
function createApp(db: Kysely<DB>, audit: Awaited<ReturnType<typeof createAudit>>["audit"]) {
  const app = express();
  app.use(express.json());
  // Stands in for the app's own session middleware.
  app.use((req, _res, next) => {
    if (req.headers.authorization === "Bearer abebe")
      (req as { user?: User }).user = { id: "user_1", name: "Abebe", organizationId: "org_1" };
    next();
  });
  app.use(
    opentrailExpress(audit, {
      getActor: (req) => {
        const user = (req as { user?: User }).user;
        return user && { type: "user", id: user.id, name: user.name };
      },
      getOrganizationId: (req) => (req as { user?: User }).user?.organizationId,
    }),
  );
  app.post("/invoices", async (req, res) => {
    const invoice = { status: "draft", ...req.body };
    // The insert and its audit event commit together, or not at all.
    await db.transaction().execute(async (tx) => {
      await tx.insertInto("invoices").values(invoice).execute();
      await audit.log(
        { action: "invoice.created", target: { type: "invoice", id: invoice.id, name: invoice.number } },
        { tx },
      );
    });
    res.status(201).json(invoice);
  });
  app.patch("/invoices/:id", async (req, res) => {
    const before = await db
      .selectFrom("invoices")
      .selectAll()
      .where("id", "=", req.params.id)
      .executeTakeFirstOrThrow();
    const after = { ...before, ...req.body };
    // Kysely has no hooks, so the route says what changed.
    const changes = Object.fromEntries(
      Object.keys(req.body)
        .filter((field) => before[field as keyof typeof before] !== after[field])
        .map((field) => [field, { before: before[field as keyof typeof before], after: after[field] }]),
    );
    await db.transaction().execute(async (tx) => {
      await tx.updateTable("invoices").set(req.body).where("id", "=", before.id).execute();
      await audit.log(
        { action: "invoice.updated", target: { type: "invoice", id: before.id, name: before.number }, changes },
        { tx },
      );
    });
    res.json(after);
  });
  return app;
}

async function check(provider: Provider) {
  const sqliteFile = join(mkdtempSync(join(tmpdir(), "opentrail-express-kysely-")), "app.db");
  const { db, audit } = await createAudit(provider, sqliteFile);
  try {
    for (const table of ["invoices", "audit_event"]) await db.schema.dropTable(table).ifExists().execute();
    await db.schema
      .createTable("invoices")
      .addColumn("id", "varchar(36)", (c) => c.primaryKey())
      .addColumn("number", "varchar(32)", (c) => c.notNull())
      .addColumn("customer", "varchar(255)", (c) => c.notNull())
      .addColumn("amount", "integer", (c) => c.notNull())
      .addColumn("status", "varchar(16)", (c) => c.notNull())
      .execute();

    // What a developer runs once: the command line tool creates the audit table.
    const env = { ...process.env, EXAMPLE_PROVIDER: provider, EXAMPLE_SQLITE_FILE: sqliteFile };
    const output = execFileSync(process.execPath, [cli, "migrate", "--config", "audit.ts", "--yes"], {
      cwd: here,
      env,
      encoding: "utf8",
    });
    assert.match(output, /Done: ran \d+ statements\./);
    const again = execFileSync(process.execPath, [cli, "migrate", "--config", "audit.ts", "--yes"], {
      cwd: here,
      env,
      encoding: "utf8",
    });
    assert.match(again, /up to date/);

    const server = createApp(db, audit).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const send = async (method: string, path: string, body: unknown) => {
      const res = await fetch(base + path, {
        method,
        headers: { authorization: "Bearer abebe", "content-type": "application/json", "user-agent": "example" },
        body: JSON.stringify(body),
      });
      assert.ok(res.ok, `${method} ${path} failed with ${res.status}: ${await res.text()}`);
    };
    try {
      await send("POST", "/invoices", { id: "inv_1", number: "INV-001", customer: "Selam PLC", amount: 100 });
      await send("PATCH", "/invoices/inv_1", { amount: 120, status: "sent" });
    } finally {
      server.close();
    }

    const { events } = await audit.query({ target: { type: "invoice", id: "inv_1" } });
    const [updated, created] = events;
    assert.equal(created?.action, "invoice.created");
    assert.equal(updated?.action, "invoice.updated");
    assert.deepEqual(updated?.actor, { type: "user", id: "user_1", name: "Abebe" });
    assert.deepEqual(updated?.target, { type: "invoice", id: "inv_1", name: "INV-001" });
    assert.equal(updated?.organizationId, "org_1");
    assert.equal(updated?.context?.userAgent, "example");
    assert.deepEqual(updated?.changes, {
      amount: { before: 100, after: 120 },
      status: { before: "draft", after: "sent" },
    });
    const line = Object.entries(updated?.changes ?? {})
      .map(([field, c]) => `${field} ${c.before} -> ${c.after}`)
      .join(", ");
    console.log(`${provider.padEnd(6)} ok: ${updated?.actor.name} updated ${updated?.target?.name} (${line})`);
  } finally {
    await db.destroy();
  }
}

const providers: Provider[] = ["sqlite"];
for (const [provider, variable] of [
  ["pg", "OPENTRAIL_PG_URL"],
  ["mysql", "OPENTRAIL_MYSQL_URL"],
  ["mssql", "OPENTRAIL_MSSQL_URL"],
] as const) {
  if (process.env[variable]) providers.push(provider);
  else console.log(`${provider.padEnd(6)} skipped: set ${variable}`);
}
for (const p of providers) await check(p);
