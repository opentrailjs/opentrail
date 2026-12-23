// Checks how much code each entry point adds to an app, gzipped, against a budget.
// Run after `pnpm build`: pnpm --filter @opentrail/benchmarks size
// Fails when an entry goes over its budget, so a change that bloats the core is noticed.
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const dist = join(dirname(fileURLToPath(import.meta.url)), "../packages/opentrail/dist");

/**
 * Budgets in kB, gzipped, for the entry and every chunk it imports, set about
 * 10% above each entry's size. A change that grows an entry past its budget
 * fails the check: raise the budget in the same change, with the reason.
 */
const BUDGETS: Record<string, number> = {
  index: 50,
  drizzle: 70,
  prisma: 70,
  "better-auth": 58,
  "better-auth-client": 1,
  // The client alone is 2 kB in an app: a bundler leaves out the sentence helpers it doesn't use.
  client: 8,
  react: 10,
  explorer: 15,
  webhook: 6,
  kafka: 7,
  rabbitmq: 8,
  formats: 4,
  s3: 6,
  datadog: 5,
  metrics: 2,
  splunk: 7,
  kysely: 54,
  express: 6,
  node: 5,
  fastify: 11,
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
