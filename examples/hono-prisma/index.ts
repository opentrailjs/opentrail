// Phase 4 check: the Hono + Prisma app records the same events as the Drizzle
// example. On SQLite always, and on Postgres and MySQL when their URLs are set:
//   OPENTRAIL_PG_URL=postgres://... OPENTRAIL_MYSQL_URL=mysql://... pnpm --filter @opentrail/example-hono-prisma start
// `docker compose up -d` in the repo root starts both databases.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { defineActions, opentrail } from "opentrail";
import { opentrailHono } from "opentrail/hono";
import type { GenerateProvider } from "opentrail/prisma";
import { opentrailExtension, prismaAdapter } from "opentrail/prisma";

const here = dirname(fileURLToPath(import.meta.url));

const actions = defineActions({
  "invoice.created": { target: "invoice", message: "{actor} created invoice {target}" },
  "invoice.updated": { target: "invoice", message: "{actor} updated invoice {target}" },
  "invoice.deleted": { target: "invoice", message: "{actor} deleted invoice {target}" },
});

// The example runs the same code with three generated clients, whose types differ.
// An app uses one database and keeps its own types.
// biome-ignore lint/suspicious/noExplicitAny: one code path for three generated Prisma clients
type AnyPrisma = any;

async function connect(provider: GenerateProvider): Promise<AnyPrisma> {
  const { PrismaClient } = await import(`./generated/${provider}/client/client.ts`);
  if (provider === "pg") {
    const { PrismaPg } = await import("@prisma/adapter-pg");
    return new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.OPENTRAIL_PG_URL }) });
  }
  if (provider === "mysql") {
    const { PrismaMariaDb } = await import("@prisma/adapter-mariadb");
    const url = new URL(process.env.OPENTRAIL_MYSQL_URL as string);
    return new PrismaClient({
      adapter: new PrismaMariaDb({
        host: url.hostname,
        port: Number(url.port || 3306),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        database: url.pathname.slice(1),
        // allowPublicKeyRetrieval is for the local test database only.
        allowPublicKeyRetrieval: true,
      }),
    });
  }
  const { PrismaBetterSqlite3 } = await import("@prisma/adapter-better-sqlite3");
  const file = join(mkdtempSync(join(tmpdir(), "opentrail-hono-prisma-")), "app.db");
  return new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${file}` }) });
}

/** Creates the tables from the SQL that `prisma migrate` would run. */
async function migrate(provider: GenerateProvider, prisma: AnyPrisma) {
  const q = provider === "mysql" ? "`" : '"';
  for (const name of ["invoices", "audit_event"])
    await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ${q}${name}${q}`);
  const sql = readFileSync(join(here, "generated", provider, "schema.sql"), "utf8");
  const statements = sql
    .split(/;\s*\n/)
    .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
    .filter(Boolean);
  for (const s of statements) await prisma.$executeRawUnsafe(s);
}

/** The app: lib/audit.ts, lib/db.ts and the routes, in one function. */
function createApp(raw: AnyPrisma) {
  const audit = opentrail({ database: prismaAdapter(raw), actions });
  const db = raw.$extends(
    opentrailExtension(audit, { models: { Invoice: { ignore: ["updatedAt"], name: (row) => String(row.number) } } }),
  );

  type Env = { Variables: { user?: { id: string; name: string; organizationId: string } } };
  const app = new Hono<Env>();
  // Stands in for the app's own session middleware.
  app.use(async (c, next) => {
    if (c.req.header("authorization") === "Bearer abebe")
      c.set("user", { id: "user_1", name: "Abebe", organizationId: "org_1" });
    await next();
  });
  app.use(
    opentrailHono(audit, {
      getActor: (c) => {
        const user = c.get("user");
        return user && { type: "user", id: user.id, name: user.name };
      },
      getOrganizationId: (c) => c.get("user")?.organizationId,
    }),
  );
  app.post("/invoices", async (c) => c.json(await db.invoice.create({ data: await c.req.json() }), 201));
  app.patch("/invoices/:id", async (c) => {
    const data = await c.req.json();
    const invoice = await db.$transaction((tx: AnyPrisma) =>
      tx.invoice.update({ where: { id: c.req.param("id") }, data }),
    );
    return c.json(invoice);
  });
  return { app, audit };
}

async function check(provider: GenerateProvider) {
  const raw = await connect(provider);
  try {
    await migrate(provider, raw);
    const { app, audit } = createApp(raw);

    const send = async (method: string, path: string, body: unknown) => {
      const res = await app.request(path, {
        method,
        headers: { authorization: "Bearer abebe", "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.ok(res.ok, `${method} ${path} failed with ${res.status}`);
    };
    await send("POST", "/invoices", { id: "inv_1", number: "INV-001", customer: "Selam PLC", amount: 100 });
    await send("PATCH", "/invoices/inv_1", { amount: 120, status: "sent" });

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
    await raw.$disconnect();
  }
}

const providers: GenerateProvider[] = ["sqlite"];
if (process.env.OPENTRAIL_PG_URL) providers.push("pg");
else console.log("pg     skipped: set OPENTRAIL_PG_URL");
if (process.env.OPENTRAIL_MYSQL_URL) providers.push("mysql");
else console.log("mysql  skipped: set OPENTRAIL_MYSQL_URL");
for (const p of providers) await check(p);
