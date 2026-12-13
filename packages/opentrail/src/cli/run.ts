import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { generateDrizzleSchema } from "../drizzle/generate";
import type { OpentrailOptions } from "../opentrail";
import { generatePrismaModel } from "../prisma/generate";
import { opentrailSchema } from "../schema";
import type { OpentrailSchema } from "../types";

export const HELP = `Usage: opentrail generate --provider <pg|mysql|sqlite> [options]

Writes the Opentrail audit table for your database tool: a Drizzle schema file, or
a Prisma model. Add it to your schema, then create a migration as usual.

Options:
  --adapter <name>     drizzle or prisma. Default: drizzle
  --provider <name>    pg, mysql or sqlite (also for Turso and Cloudflare D1)
  --table <name>       Table name. Default: audit_event
  --model <name>       Prisma model name. Default: from the table name (AuditEvent)
  --config <path>      The file that exports your opentrail() instance. Adds the
                       columns and tables your plugins need (for example the
                       delivery table for sinks).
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
  let schema: OpentrailSchema | undefined;
  if (values.config !== undefined) {
    try {
      schema = await loadSchema(resolve(io.cwd, values.config));
    } catch (error) {
      io.err(`${(error as Error).message.replace(/^\[opentrail\] /, "")}\n`);
      return 1;
    }
  }
  let source: string;
  try {
    const tableName = values.table ?? "audit_event";
    source =
      adapter === "prisma"
        ? generatePrismaModel({ provider, tableName, modelName: values.model, schema })
        : generateDrizzleSchema({ provider, tableName, schema });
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

function isInstance(value: unknown): value is { options: OpentrailOptions } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { log?: unknown }).log === "function" &&
    typeof (value as { options?: unknown }).options === "object"
  );
}

/** Imports the app's file and reads the plugins' columns and tables from its opentrail() instance. */
async function loadSchema(file: string): Promise<OpentrailSchema> {
  if (!existsSync(file)) throw new Error(`Couldn't find the config file ${file}.`);
  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
  } catch (error) {
    const hint = /\.[cm]?tsx?$/.test(file)
      ? "\nFor a TypeScript file, try: npx tsx node_modules/.bin/opentrail generate ..."
      : "";
    throw new Error(`Couldn't load ${file}: ${(error as Error).message}${hint}`);
  }
  const candidates = [mod.audit, mod.default, ...Object.values(mod)];
  const found = candidates.find(isInstance);
  if (!found) {
    throw new Error(`${file} doesn't export an opentrail() instance. Export it as \`audit\` or as the default export.`);
  }
  return opentrailSchema(found.options);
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
      config: { type: "string" },
      output: { type: "string", short: "o" },
      force: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
}
