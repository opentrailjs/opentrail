import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { generateDrizzleSchema } from "../drizzle/generate";
import { generatePrismaModel } from "../prisma/generate";

export const HELP = `Usage: opentrail generate --provider <pg|mysql|sqlite> [options]

Writes the Opentrail audit table for your database tool: a Drizzle schema file, or
a Prisma model. Add it to your schema, then create a migration as usual.

Options:
  --adapter <name>     drizzle or prisma. Default: drizzle
  --provider <name>    pg, mysql or sqlite (also for Turso and Cloudflare D1)
  --table <name>       Table name. Default: audit_event
  --model <name>       Prisma model name. Default: from the table name (AuditEvent)
  --output <path>      File to write, or "-" for the terminal.
                       Default: ./audit-schema.ts (Drizzle), ./audit-model.prisma (Prisma)
  --force              Overwrite the file if it exists
  -h, --help           Show this help
`;

export interface Io {
  cwd: string;
  out(text: string): void;
  err(text: string): void;
}

/** Runs the CLI and returns the exit code. */
export async function run(argv: string[], io: Io): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    io.err(`${(error as Error).message}\n\n${HELP}`);
    return 1;
  }
  const { values, positionals } = parsed;
  if (values.help || positionals.length === 0) {
    io.out(HELP);
    return values.help ? 0 : 1;
  }
  const [command] = positionals;
  if (command !== "generate") {
    io.err(`Unknown command "${command}".\n\n${HELP}`);
    return 1;
  }
  const adapter = values.adapter ?? "drizzle";
  if (adapter !== "drizzle" && adapter !== "prisma") {
    io.err(`Adapter "${adapter}" isn't supported. Use --adapter drizzle or --adapter prisma.\n`);
    return 1;
  }
  if (values.model !== undefined && adapter !== "prisma") {
    io.err("--model only applies to --adapter prisma.\n");
    return 1;
  }
  const provider = values.provider;
  if (provider !== "pg" && provider !== "mysql" && provider !== "sqlite") {
    io.err(`Pass --provider pg, mysql or sqlite.\n\n${HELP}`);
    return 1;
  }
  let source: string;
  try {
    const tableName = values.table ?? "audit_event";
    source =
      adapter === "prisma"
        ? generatePrismaModel({ provider, tableName, modelName: values.model })
        : generateDrizzleSchema({ provider, tableName });
  } catch (error) {
    io.err(`${(error as Error).message.replace(/^\[opentrail\] /, "")}\n`);
    return 1;
  }
  const output = values.output ?? (adapter === "prisma" ? "./audit-model.prisma" : "./audit-schema.ts");
  if (output === "-") {
    io.out(source);
    return 0;
  }
  const file = resolve(io.cwd, output);
  if (existsSync(file) && !values.force) {
    io.err(`${relative(io.cwd, file)} already exists. Pass --force to overwrite it.\n`);
    return 1;
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, source);
  const next =
    adapter === "prisma"
      ? "copy the model into your schema.prisma (or keep the file beside it if your schema is a folder) and run `npx prisma migrate dev` to create the migration."
      : "add it to your Drizzle schema and run `npx drizzle-kit generate` to create the migration.";
  io.out(`Wrote ${relative(io.cwd, file)}.\nNext: ${next}\n`);
  return 0;
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      adapter: { type: "string" },
      provider: { type: "string" },
      table: { type: "string" },
      model: { type: "string" },
      output: { type: "string", short: "o" },
      force: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
}
