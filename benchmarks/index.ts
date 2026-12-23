// Measures what Opentrail costs an app: the time log() adds to a request, with
// and without the append-only guard, how long a page of the feed takes to read,
// and how fast checkpoints and verify run.
// SQLite always; Postgres and MySQL when their URLs are set:
//   OPENTRAIL_PG_URL=postgres://... OPENTRAIL_MYSQL_URL=mysql://... pnpm --filter @opentrail/benchmarks bench
// Run `pnpm build` first. Results go to the terminal, and to the job summary in CI.
// The numbers depend on the machine and the database, so nothing here fails on speed.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePlugin, opentrail, opentrailSchema } from "opentrail";
import { auditTable, type DrizzleProvider, drizzleAdapter, pluginTable } from "opentrail/drizzle";

const SECRET = "benchmark-checkpoint-secret-32-characters";
const TABLE = "bench_event";
const CHECKPOINTS = "bench_checkpoint";
/** log() calls timed one at a time, per run. */
const SINGLE = Number(process.env.BENCH_SINGLE ?? 2000);
/** Events written with logMany() in batches of 100, then read, checkpointed and verified. */
const BULK = Number(process.env.BENCH_BULK ?? 20_000);
/** Pages read from those events, each one organization's. */
const READS = Number(process.env.BENCH_READS ?? 500);
/** Organizations the events are spread over. */
const ORGANIZATIONS = 100;

// biome-ignore lint/suspicious/noExplicitAny: one code path for three Drizzle database types
type AnyDb = any;

const region = definePlugin({
  id: "region",
  schema: { region: { type: "string" } },
  hooks: { before: (event) => ({ ...event, fields: { region: "eu-west", ...event.fields } }) },
});

interface Target {
  name: string;
  provider: DrizzleProvider;
  connect(): Promise<{ db: AnyDb; exec(statement: string): Promise<unknown>; close(): Promise<void> }>;
}

const targets: Target[] = [
  {
    name: "SQLite (libsql, file)",
    provider: "sqlite",
    async connect() {
      const { createClient } = await import("@libsql/client");
      const { drizzle } = await import("drizzle-orm/libsql");
      const file = join(mkdtempSync(join(tmpdir(), "opentrail-bench-")), "bench.db");
      const client = createClient({ url: `file:${file}` });
      await client.execute("PRAGMA journal_mode = WAL");
      return { db: drizzle({ client }), exec: (s) => client.execute(s), close: async () => client.close() };
    },
  },
];
if (process.env.OPENTRAIL_PG_URL) {
  targets.push({
    name: "Postgres",
    provider: "pg",
    async connect() {
      const { Pool } = await import("pg");
      const { drizzle } = await import("drizzle-orm/node-postgres");
      const client = new Pool({ connectionString: process.env.OPENTRAIL_PG_URL, max: 4 });
      return { db: drizzle({ client }), exec: (s) => client.query(s), close: () => client.end() };
    },
  });
}
if (process.env.OPENTRAIL_MYSQL_URL) {
  targets.push({
    name: "MySQL",
    provider: "mysql",
    async connect() {
      const mysql = await import("mysql2/promise");
      const { drizzle } = await import("drizzle-orm/mysql2");
      // allowPublicKeyRetrieval is for the local test database only.
      const client = mysql.createPool({
        uri: process.env.OPENTRAIL_MYSQL_URL as string,
        connectionLimit: 4,
        allowPublicKeyRetrieval: true,
      });
      return { db: drizzle(client, { mode: "default" }), exec: (s) => client.query(s), close: () => client.end() };
    },
  });
}

async function ddl(provider: DrizzleProvider, tables: Record<string, unknown>): Promise<string[]> {
  const kit = await import("drizzle-kit/api");
  if (provider === "pg") return kit.generateMigration(kit.generateDrizzleJson({}), kit.generateDrizzleJson(tables));
  if (provider === "mysql") {
    return kit.generateMySQLMigration(
      await kit.generateMySQLDrizzleJson({}),
      await kit.generateMySQLDrizzleJson(tables),
    );
  }
  return kit.generateSQLiteMigration(
    await kit.generateSQLiteDrizzleJson({}),
    await kit.generateSQLiteDrizzleJson(tables),
  );
}

/** The guard SQL from the CLI, the way an app would add it as a migration. */
async function guardSql(provider: DrizzleProvider): Promise<string[]> {
  const cli = join(import.meta.dirname, "../packages/opentrail/dist/cli.mjs");
  const config = join(mkdtempSync(join(tmpdir(), "opentrail-bench-")), "audit.mjs");
  writeFileSync(
    config,
    `export const audit = { log() {}, options: { plugins: [{ id: "region", schema: { region: { type: "string" } } }], secret: "x", checkpoints: { tableName: "${CHECKPOINTS}" } } };\n`,
  );
  const text = execFileSync(
    process.execPath,
    [cli, "guard", "--provider", provider, "--table", TABLE, "--config", config, "-o", "-"],
    { encoding: "utf8" },
  );
  return text.split("--> statement-breakpoint");
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] as number;
}

interface Row {
  database: string;
  single: { perSecond: number; p50: number; p95: number };
  guarded: { perSecond: number; p50: number; p95: number };
  bulk: number;
  first: { p50: number; p95: number };
  deep: { p50: number; p95: number };
  checkpoint: number;
  verify: number;
}

async function timeSingles(audit: ReturnType<typeof opentrail>, n: number) {
  const times: number[] = [];
  const start = performance.now();
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    await audit.log({
      action: "invoice.updated",
      actor: { type: "user", id: `user_${i % 50}` },
      target: { type: "invoice", id: `inv_${i}` },
      changes: { amount: { before: i, after: i + 1 }, status: { before: "draft", after: "sent" } },
      metadata: { requestId: `req_${i}` },
    });
    times.push(performance.now() - t);
  }
  const total = performance.now() - start;
  times.sort((a, b) => a - b);
  return { perSecond: Math.round((n / total) * 1000), p50: percentile(times, 50), p95: percentile(times, 95) };
}

/** One organization's page of 50 events, the newest ones or the page after a cursor from further back. */
async function timeReads(audit: ReturnType<typeof opentrail>, n: number, deep: boolean) {
  const cursors = new Map<string, string>();
  if (deep) {
    for (let i = 0; i < ORGANIZATIONS; i++) {
      let cursor: string | undefined;
      for (let page = 0; page < 3; page++) {
        const read = await audit.query({ organizationId: `org_${i}`, limit: 50, cursor });
        cursor = read.nextCursor ?? cursor;
      }
      if (cursor) cursors.set(`org_${i}`, cursor);
    }
  }
  const times: number[] = [];
  for (let i = 0; i < n; i++) {
    const organizationId = `org_${(i * 37) % ORGANIZATIONS}`;
    const t = performance.now();
    const { events } = await audit.query({ organizationId, limit: 50, cursor: cursors.get(organizationId) });
    times.push(performance.now() - t);
    if (events.length !== 50) throw new Error(`Expected a full page, got ${events.length} events`);
  }
  times.sort((a, b) => a - b);
  return { p50: percentile(times, 50), p95: percentile(times, 95) };
}

async function bench(target: Target): Promise<Row> {
  const { db, exec, close } = await target.connect();
  try {
    const options = { plugins: [region], checkpoints: { tableName: CHECKPOINTS } };
    const schema = opentrailSchema(options);
    const tables = {
      events: auditTable(target.provider, TABLE, schema.fields),
      checkpoints: pluginTable(target.provider, CHECKPOINTS, schema.tables[CHECKPOINTS] as never),
    };
    const q = target.provider === "mysql" ? "`" : '"';
    const reset = async () => {
      for (const name of [TABLE, CHECKPOINTS]) await exec(`DROP TABLE IF EXISTS ${q}${name}${q}`);
      for (const s of await ddl(target.provider, tables)) await exec(s);
    };
    const audit = opentrail({
      database: drizzleAdapter(db, { tableName: TABLE, provider: target.provider }),
      plugins: [region],
      secret: SECRET,
      checkpoints: { tableName: CHECKPOINTS, delay: 0, maxEvents: 1000 },
    });

    await reset();
    await timeSingles(audit, 1000); // warm up
    const single = await timeSingles(audit, SINGLE);

    await reset();
    for (const s of await guardSql(target.provider)) await exec(s);
    await timeSingles(audit, 1000);
    const guarded = await timeSingles(audit, SINGLE);

    await reset();
    const batch = Array.from({ length: 100 }, (_, i) => ({
      action: "invoice.updated",
      organizationId: `org_${i % ORGANIZATIONS}`,
      actor: { type: "user" as const, id: `user_${i % 50}` },
      target: { type: "invoice", id: `inv_${i}` },
      changes: { amount: { before: i, after: i + 1 } },
    }));
    let start = performance.now();
    for (let written = 0; written < BULK; written += batch.length) await audit.logMany(batch);
    const bulk = Math.round((BULK / (performance.now() - start)) * 1000);

    await timeReads(audit, 100, false); // warm up
    const first = await timeReads(audit, READS, false);
    const deep = await timeReads(audit, READS, true);

    await new Promise((r) => setTimeout(r, 5));
    start = performance.now();
    let covered = 0;
    for (;;) {
      const { created } = await audit.checkpoint();
      if (created.length === 0) break;
      covered += created.reduce((n, c) => n + c.count, 0);
    }
    const checkpoint = Math.round((covered / (performance.now() - start)) * 1000);

    start = performance.now();
    const report = await audit.verify();
    const verify = Math.round((report.events / (performance.now() - start)) * 1000);
    if (!report.ok || report.events !== BULK)
      throw new Error(`verify failed on ${target.name}: ${report.problem?.message}`);

    await exec(`DROP TABLE IF EXISTS ${q}${TABLE}${q}`);
    await exec(`DROP TABLE IF EXISTS ${q}${CHECKPOINTS}${q}`);
    return { database: target.name, single, guarded, bulk, first, deep, checkpoint, verify };
  } finally {
    await close();
  }
}

const ms = (n: number) => `${n.toFixed(2)} ms`;
const num = (n: number) => n.toLocaleString("en-US");

const rows: Row[] = [];
for (const target of targets) {
  console.error(`Running on ${target.name}...`);
  rows.push(await bench(target));
}

const report = [
  "### Benchmarks",
  "",
  `Node ${process.version}, ${SINGLE} single log() calls and ${num(BULK)} events with logMany() per database, one connection at a time. Times vary with the machine; compare runs on the same machine.`,
  "",
  "**log() one event at a time**",
  "",
  "| Database | Events/s | p50 | p95 | With guard: events/s | p50 | p95 |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ...rows.map(
    (r) =>
      `| ${r.database} | ${num(r.single.perSecond)} | ${ms(r.single.p50)} | ${ms(r.single.p95)} | ${num(r.guarded.perSecond)} | ${ms(r.guarded.p50)} | ${ms(r.guarded.p95)} |`,
  ),
  "",
  `**Read a page of 50 events of one organization, from ${num(BULK)} events**`,
  "",
  "| Database | Newest page: p50 | p95 | A later page: p50 | p95 |",
  "| --- | --- | --- | --- | --- |",
  ...rows.map(
    (r) => `| ${r.database} | ${ms(r.first.p50)} | ${ms(r.first.p95)} | ${ms(r.deep.p50)} | ${ms(r.deep.p95)} |`,
  ),
  "",
  "**Batches and checkpoints**",
  "",
  "| Database | logMany(), events/s | checkpoint(), events/s | verify(), events/s |",
  "| --- | --- | --- | --- |",
  ...rows.map((r) => `| ${r.database} | ${num(r.bulk)} | ${num(r.checkpoint)} | ${num(r.verify)} |`),
  "",
].join("\n");

console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
