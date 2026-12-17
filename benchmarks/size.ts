// Checks how much code each entry point adds to an app, gzipped, against a budget.
// Run after `pnpm build`: pnpm --filter @opentrail/benchmarks size
// Fails when an entry goes over its budget, so a change that bloats the core is noticed.
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const dist = join(dirname(fileURLToPath(import.meta.url)), "../packages/opentrail/dist");

/**
 * Budgets in kB, gzipped, for the entry and every chunk it imports. About 10%
 * above the size when set: on Dec 14, 2026, after the pre-release security
 * fixes, and for the entries the fixes from the December 2026 review grew,
 * after them.
 */
const BUDGETS: Record<string, number> = {
  index: 43,
  drizzle: 64,
  prisma: 59,
  "better-auth": 49,
  "better-auth-client": 1,
  client: 4,
  react: 10,
  explorer: 15,
  webhook: 6,
  kafka: 7,
  rabbitmq: 8,
  formats: 4,
  s3: 6,
  datadog: 5,
  metrics: 2,
  splunk: 6,
  kysely: 49,
  express: 6,
  node: 3,
  fastify: 8,
  nestjs: 7,
  trpc: 7,
  agent: 5,
};

/**
 * The file and every chunk it imports, followed through static relative
 * imports. Chunks loaded with import() load on first use and aren't counted.
 */
function closure(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen;
  seen.add(file);
  const source = readFileSync(join(dist, file), "utf8");
  for (const match of source.matchAll(/(?:\bfrom|^import)\s*["']\.\/([^"']+)["']/gm)) {
    closure(match[1] as string, seen);
  }
  return seen;
}

const rows: string[] = [];
let over = 0;
for (const [entry, budget] of Object.entries(BUDGETS)) {
  const files = closure(`${entry}.js`);
  const raw = [...files].reduce((n, f) => n + readFileSync(join(dist, f)).length, 0);
  // Gzipped together, as a bundler would put them in one file.
  const gzip = gzipSync(Buffer.concat([...files].map((f) => readFileSync(join(dist, f))))).length;
  const kb = gzip / 1024;
  const ok = kb <= budget;
  if (!ok) over++;
  rows.push(
    `| opentrail${entry === "index" ? "" : `/${entry.replace("better-auth-client", "better-auth/client")}`} | ${(raw / 1024).toFixed(1)} kB | ${kb.toFixed(1)} kB | ${budget} kB | ${ok ? "ok" : "over"} |`,
  );
}

const table = [
  "### Bundle size",
  "",
  "Each entry point with the shared chunks it imports. Libraries it lists as peers (Drizzle, Prisma, React and so on) are not counted.",
  "",
  "| Import | Built | Gzipped | Budget | |",
  "| --- | --- | --- | --- | --- |",
  ...rows,
  "",
].join("\n");
console.log(table);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`);
if (over > 0) {
  console.error(`${over} ${over === 1 ? "entry is" : "entries are"} over budget.`);
  process.exit(1);
}
