import { createWriteStream, existsSync, statSync } from "node:fs";
import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { DEFAULT_CHECKPOINT_TABLE } from "../checkpoint-config";
import { whileLoadingForCli } from "../cli-loading";
import { generateDrizzleSchema } from "../drizzle/generate";
import { appendOnlyGuard } from "../guard";
import { generateKyselySchema } from "../kysely/sql";
import type { Opentrail, OpentrailOptions } from "../opentrail";
import type { Duration } from "../plugin";
import { generatePrismaModel, prismaMysqlKeyCollation } from "../prisma/generate";
import { DEFAULT_HOLD_TABLE, DEFAULT_RETENTION_TABLE } from "../retention-config";
import { opentrailSchema } from "../schema";
import type { OpentrailAdapter, OpentrailSchema } from "../types";
import { findConfig, importConfig, loadEnv, NOT_FOUND, shown } from "./config";

export const HELP = `Usage: opentrail <command> [options]

Commands:
  generate     Write the audit table: a Drizzle schema file, a Prisma model, or
               SQL for Kysely. Add it to your schema, then migrate as usual.
  migrate      Kysely only: create the audit tables, or add what is missing
               (new plugin tables and columns). Shows the SQL and asks first.
               Needs the config.
  guard        Write SQL that makes the audit tables append-only: the database
               refuses UPDATE and DELETE. Add it as a migration of its own.
               Works on Postgres, MySQL, SQLite and SQL Server.
  checkpoint   Sign a checkpoint over the events written since the last one.
               Needs the config, and the checkpoints option in it.
  verify       Check every checkpoint and every event it covers, and name the
               first event that was changed, deleted or added. Needs the config.
  accept-late <id...>
               Cover events verify reports as late or added, once you've
               checked they are genuine: signs a revision of their
               checkpoint with them in. Needs the config and --reason.
  prune        Remove events older than retention.keep, except those on legal
               hold and those a sink hasn't sent yet. Needs the config, and the
               retention option in it. --dry-run shows what would go.
  export       Write events to a file as CSV or NDJSON. Needs the config.
  health       Show each sink's delivery lag, waiting events and failed tries.
               Exits with 1 when a sink is failing or behind, for cron jobs and
               health probes. Needs the config.
  secret       Print a new secret for the secret option, as the
               OPENTRAIL_SECRET environment variable.
  keygen       Print a new Ed25519 key pair for checkpoints, as environment
               variables: the private key for checkpoints.privateKey, the
               public key for checkpoints.publicKey.
  erase <id>   Forget one person: delete their key, so the personal data in
               their events can't be read again. Asks first. Needs the config,
               and the personalData option in it.
  rewrap-keys  Wrap every person's key with the first secret, so the older
               secrets can be dropped. Needs the config, and the
               personalData option in it.

Options:
  --adapter <name>     generate: drizzle, prisma or kysely. Default: the
                       adapter in the config, else drizzle
  --provider <name>    generate, guard: pg (or postgresql), mysql or sqlite (also
                       for Turso and Cloudflare D1), and mssql (SQL Server) for
                       guard and generate --adapter kysely. Default: the
                       adapter's database in the config
  --table <name>       Event table name. Default: the adapter's in the config,
                       else audit_event
  --model <name>       Prisma model name. Default: the adapter's in the config,
                       else from the table name (AuditEvent)
  --config <path>      The file that exports your opentrail() instance. Without
                       it, the CLI looks for audit.ts in the project, lib/,
                       utils/, server/ and lib/server/, also under src/ and
                       app/. TypeScript and tsconfig path aliases work, and
                       .env.local and .env are read first. generate and guard
                       use it when there is one, for your adapter, plugins,
                       checkpoints and retention.
  -o, --output <path>  File to write, or "-" for the terminal. Default:
                       ./audit-schema.ts (Drizzle), ./audit-model.prisma (Prisma),
                       ./audit-schema.sql (Kysely), ./audit-guard.sql (guard),
                       ./audit-export.csv (export). For migrate, writes the SQL
                       there instead of running it.
  -y, --yes            migrate, prune, erase: go ahead without asking. Needed
                       without a terminal, as in a cron job
  --dry-run            prune: count what would be removed, and remove nothing
  --format <name>      export: csv or ndjson. Default: csv
  --organization <id>  export: only this organization's events
  --from <date>        export: events at or after this ISO date
  --to <date>          export: events before this ISO date
  --behind-after <t>   health: a sink is behind when its oldest waiting event
                       is older than this, such as 30s, 5m or 1h. Default: 1m
  --json               health: print the result as JSON
  --reason <text>      erase: why, recorded in the personal_data.erased event.
                       accept-late: why the events are genuine, signed with them
  --expect <hash>      verify: a checkpoint hash you kept outside the database. It
                       must still be in the chain. Repeat it for more than one
  --ignore-holds       erase: erase even when a legal hold names the person
  --force              Overwrite the file if it exists
  -h, --help           Show this help
`;

export interface Io {
  cwd: string;
  /** Writes to the terminal, or the pipe. A promise says when it can take more. */
  out(text: string): void | Promise<void>;
  err(text: string): void;
  /** Asks a yes or no question. Without it, a question that needs an answer fails, and --yes is needed. */
  confirm?(question: string): Promise<boolean>;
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
  const [command = "", ...rest] = positionals;
  if (Object.hasOwn(OPTIONS, command) && unknownInput(command, rest, values, io)) return 1;
  switch (command) {
    case "generate":
      return generate(values, io);
    case "guard":
      return guard(values, io);
    case "migrate":
      return migrate(values, io);
    case "checkpoint":
      return checkpoint(values, io);
    case "verify":
      return verify(values, io);
    case "accept-late":
      return acceptLate(rest, values, io);
    case "prune":
      return prune(values, io);
    case "export":
      return exportEvents(values, io);
    case "health":
      return health(values, io);
    case "secret":
      return secret(io);
    case "keygen":
      return keygen(io);
    case "erase":
      return erase(rest, values, io);
    case "rewrap-keys":
      return rewrapKeys(values, io);
    default:
      io.err(`Unknown command "${command}".\n\n${HELP}`);
      return 1;
  }
}

type Values = ReturnType<typeof parse>["values"];

/**
 * The options each command takes. Any other is refused, so that
 * `erase --dry-run --yes` doesn't erase. The ones `migrate` and `guard`
 * refuse with a reason of their own are here too.
 */
const OPTIONS: Record<string, readonly (keyof Values)[]> = {
  generate: ["config", "adapter", "provider", "table", "model", "output", "force"],
  guard: ["config", "adapter", "provider", "table", "model", "output", "force"],
  migrate: ["config", "adapter", "provider", "model", "output", "force", "yes"],
  checkpoint: ["config"],
  verify: ["config", "expect"],
  "accept-late": ["config", "reason"],
  prune: ["config", "yes", "dry-run"],
  export: ["config", "format", "organization", "from", "to", "output", "force"],
  health: ["config", "json", "behind-after"],
  secret: [],
  keygen: [],
  erase: ["config", "yes", "reason", "ignore-holds"],
  "rewrap-keys": ["config"],
};

/** Commands that take ids after their name. */
const TAKES_IDS = new Set(["erase", "accept-late"]);

/** Says so and returns true when a command was given something it doesn't take. */
function unknownInput(command: string, rest: string[], values: Values, io: Io): boolean {
  const takes = OPTIONS[command] ?? [];
  const extra = Object.keys(values).find((name) => !takes.includes(name as keyof Values));
  if (extra) {
    const known = takes.length > 0 ? `It takes ${takes.map((name) => `--${name}`).join(", ")}.` : "It takes none.";
    io.err(`opentrail ${command} has no --${extra} option. ${known}\n`);
    return true;
  }
  if (rest.length === 0 || TAKES_IDS.has(command)) return false;
  io.err(`opentrail ${command} doesn't take "${rest[0]}".\n`);
  return true;
}

type Provider = "pg" | "mysql" | "sqlite" | "mssql";

/**
 * --provider, or the database of the adapter in the config. A flag that
 * disagrees with the config would describe a database the app doesn't use.
 */
function readProvider(
  values: Values,
  io: Io,
  mssql: false,
  configured?: Provider,
): "pg" | "mysql" | "sqlite" | undefined;
function readProvider(values: Values, io: Io, mssql: true, configured?: Provider): Provider | undefined;
function readProvider(values: Values, io: Io, mssql: boolean, configured?: Provider): Provider | undefined {
  // Prisma's schema says "postgresql", so take that spelling too.
  const given = values.provider === "postgresql" || values.provider === "postgres" ? "pg" : values.provider;
  if (differs(io, "provider", given, configured, "is for")) return undefined;
  const provider = given ?? configured;
  if (mssql && provider === "mssql") return provider;
  if (provider !== "pg" && provider !== "mysql" && provider !== "sqlite") {
    io.err(
      provider === "mssql"
        ? "SQL Server is supported by the Kysely adapter only: use generate --adapter kysely, or migrate.\n"
        : `Pass --provider pg, mysql${mssql ? ", sqlite or mssql" : " or sqlite"}.\n\n${HELP}`,
    );
    return undefined;
  }
  return provider;
}

/**
 * The event table: --table, or the one the adapter in the config uses, so the
 * schema and the guard match the table the app writes to.
 */
function eventTable(values: Values, configured: string | undefined, io: Io): string | undefined {
  if (values.table !== undefined && configured !== undefined && values.table !== configured) {
    io.err(`--table is "${values.table}", but the adapter in your config uses "${configured}". Leave out --table.\n`);
    return undefined;
  }
  return values.table ?? configured ?? "audit_event";
}

const errorText = (error: unknown) => `${(error as Error).message.replace(/^\[opentrail\] /, "")}\n`;

/** The file at a path a command was given, or `null` when it can't be written, after saying why. */
function outputFile(output: string, values: Values, io: Io): string | null {
  const file = resolve(io.cwd, output);
  const found = statSync(file, { throwIfNoEntry: false });
  if (found?.isDirectory()) {
    io.err(`${relative(io.cwd, file) || output} is a folder. Pass the name of a file.\n`);
    return null;
  }
  if (found && !values.force) {
    io.err(`${relative(io.cwd, file)} already exists. Pass --force to overwrite it.\n`);
    return null;
  }
  return file;
}

/**
 * Writes a stream to a file. It goes to a new file beside it, which takes its
 * place at the end: a run that fails leaves the old one as it was.
 */
async function writeStream(file: string, stream: ReadableStream<Uint8Array>): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  // A link stays a link: the file it points at is replaced. A device, such as /dev/null, is written to.
  const target = await realpath(file).catch(() => file);
  const found = statSync(target, { throwIfNoEntry: false });
  if (found && !found.isFile()) return pipeline(stream, createWriteStream(target));
  const partial = `${target}.${process.pid}.tmp`;
  try {
    await pipeline(stream, createWriteStream(partial));
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

/** Writes `source` to `--output`, or to the terminal with `--output -`. Returns the file written, or `null`. */
async function writeOutput(source: string, values: Values, fallback: string, io: Io): Promise<string | null | 1> {
  const output = values.output ?? fallback;
  if (output === "-") {
    io.out(source);
    return null;
  }
  const file = outputFile(output, values, io);
  if (file === null) return 1;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, source);
  return relative(io.cwd, file);
}

/** Whether a flag disagrees with the adapter in the config, and says so: the config describes the app's real table. */
function differs(
  io: Io,
  flag: string,
  given: string | undefined,
  configured: string | undefined,
  says: string,
): boolean {
  if (given === undefined || configured === undefined || given === configured) return false;
  io.err(`--${flag} is "${given}", but the adapter in your config ${says} "${configured}". Leave out --${flag}.\n`);
  return true;
}

const GENERATES = new Set(["drizzle", "prisma", "kysely"]);

async function generate(values: Values, io: Io): Promise<number> {
  let schema: OpentrailSchema | undefined;
  let database: OpentrailAdapter | undefined;
  const file = configFile(values, io);
  if (file !== undefined) {
    try {
      const options = (await loadInstance(file, io.cwd)).options;
      schema = opentrailSchema(options);
      database = options.database;
    } catch (error) {
      io.err(errorText(error));
      return 1;
    }
  }
  // An adapter the CLI writes tables for; another one (memory, say) leaves the choice to the flags.
  const own = database && GENERATES.has(database.id) ? database : undefined;
  if (differs(io, "adapter", values.adapter, own?.id, "is")) return 1;
  const adapter = values.adapter ?? own?.id ?? "drizzle";
  if (adapter !== "drizzle" && adapter !== "prisma" && adapter !== "kysely") {
    io.err(`Adapter "${adapter}" isn't supported. Use --adapter drizzle, prisma or kysely.\n`);
    return 1;
  }
  if (values.model !== undefined && adapter !== "prisma") {
    io.err("--model only applies to --adapter prisma.\n");
    return 1;
  }
  if (differs(io, "model", values.model, own?.schema?.model, "uses")) return 1;
  const provider =
    adapter === "kysely"
      ? readProvider(values, io, true, own?.schema?.provider)
      : readProvider(values, io, false, own?.schema?.provider);
  if (!provider) return 1;
  const tableName = eventTable(values, database?.tableName, io);
  if (!tableName) return 1;
  // The adapter's renamed event columns, from its `fields`.
  const fields = database?.fields ? { fields: database.fields } : {};
  let source: string;
  try {
    source =
      adapter === "kysely"
        ? generateKyselySchema({ provider, tableName, schema, ...fields })
        : adapter === "prisma"
          ? generatePrismaModel({
              provider: provider as "pg" | "mysql" | "sqlite",
              tableName,
              modelName: values.model ?? own?.schema?.model,
              schema,
              ...fields,
            })
          : generateDrizzleSchema({ provider: provider as "pg" | "mysql" | "sqlite", tableName, schema, ...fields });
  } catch (error) {
    io.err(errorText(error));
    return 1;
  }
  const fallback = { drizzle: "./audit-schema.ts", prisma: "./audit-model.prisma", kysely: "./audit-schema.sql" };
  const written = await writeOutput(source, values, fallback[adapter], io);
  if (written === 1) return 1;
  if (written === null) return 0;
  const next = {
    prisma:
      "copy the model into your schema.prisma (or keep the file beside it if your schema is a folder), run `npx prisma migrate dev` to create the migration, then `npx prisma generate` so the client has the model.",
    drizzle: "add it to your Drizzle schema and run `npx drizzle-kit generate` to create the migration.",
    kysely:
      "run it once on your database, or add it to your Kysely migrations. `opentrail migrate` can run it for you.",
  };
  io.out(`Wrote ${written}.\nNext: ${next[adapter]}\n`);
  if (adapter === "prisma" && provider === "mysql") {
    // Prisma can't set a collation, and MySQL's default one ignores case.
    io.out(
      "On MySQL, create the migration with `npx prisma migrate dev --create-only` and add this at the end of its migration.sql, " +
        `so organization ids and idempotency keys compare with case:\n\n${prismaMysqlKeyCollation(tableName, database?.fields)}\n\n` +
        "Then run `npx prisma migrate dev`.\n",
    );
  }
  return 0;
}

async function migrate(values: Values, io: Io): Promise<number> {
  if (values.adapter !== undefined || values.provider !== undefined || values.model !== undefined) {
    io.err("migrate reads the database from your config: leave out --adapter, --provider and --model.\n");
    return 1;
  }
  const audit = await requireInstance(values, io, "migrate", null);
  if (!audit) return 1;
  const database = audit.options.database;
  if (!database.schema?.migrate) {
    io.err(
      `migrate works with the Kysely adapter. With ${database.id}, run \`opentrail generate --adapter ${database.id}\` and your usual migration tool.\n`,
    );
    return 1;
  }
  try {
    const plan = await database.schema.migrate();
    if (plan.statements.length === 0) {
      io.out("The database is up to date. Nothing to do.\n");
      return 0;
    }
    const sqlText = `${plan.statements.join(";\n\n")};\n`;
    const notes = plan.notes.map((n) => `Note: ${n}\n`).join("");
    if (values.output !== undefined) {
      const written = await writeOutput(
        `-- Opentrail: what the database is missing. Generated by \`opentrail migrate\`.\n\n${sqlText}`,
        values,
        "./audit-migration.sql",
        io,
      );
      if (written === 1) return 1;
      if (written !== null) io.out(`Wrote ${written}.\n${notes}`);
      return 0;
    }
    io.out(`Opentrail will run:\n\n${sqlText}\n${notes}`);
    if (!values.yes) {
      if (!io.confirm) {
        io.err("Pass --yes to run it, or --output <file> to save the SQL instead.\n");
        return 1;
      }
      if (!(await io.confirm("Run it now?"))) {
        io.out("Nothing was changed.\n");
        return 1;
      }
    }
    await plan.run();
    const n = plan.statements.length;
    io.out(`Done: ran ${n} ${n === 1 ? "statement" : "statements"}.\n`);
    return 0;
  } catch (error) {
    io.err(errorText(error));
    return 1;
  }
}

async function guard(values: Values, io: Io): Promise<number> {
  if (values.adapter !== undefined || values.model !== undefined) {
    io.err("guard writes plain SQL: leave out --adapter and --model.\n");
    return 1;
  }
  let options: OpentrailOptions | undefined;
  const file = configFile(values, io);
  if (file !== undefined) {
    try {
      options = (await loadInstance(file, io.cwd)).options;
    } catch (error) {
      io.err(errorText(error));
      return 1;
    }
  }
  const provider = readProvider(values, io, true, options?.database?.schema?.provider);
  if (!provider) return 1;
  const tableName = eventTable(values, options?.database?.tableName, io);
  if (!tableName) return 1;
  let source: string;
  try {
    source = appendOnlyGuard({
      provider,
      tableName,
      schema: options ? opentrailSchema(options) : undefined,
      ...(options?.database?.fields ? { fields: options.database.fields } : {}),
      checkpointTable: options?.checkpoints ? (options.checkpoints.tableName ?? DEFAULT_CHECKPOINT_TABLE) : undefined,
      retentionTable:
        options?.retention && options.checkpoints
          ? (options.retention.tableName ?? DEFAULT_RETENTION_TABLE)
          : undefined,
      holdTable: options?.retention ? (options.retention.holdTableName ?? DEFAULT_HOLD_TABLE) : undefined,
      keep: options?.retention?.keep,
    });
  } catch (error) {
    io.err(errorText(error));
    return 1;
  }
  const written = await writeOutput(source, values, "./audit-guard.sql", io);
  if (written === 1) return 1;
  if (written === null) return 0;
  const empty: Record<string, string> = {
    drizzle: "`npx drizzle-kit generate --custom`",
    prisma: "`npx prisma migrate dev --create-only`",
  };
  const tool = empty[options?.database?.id ?? ""];
  const next =
    provider === "mssql"
      ? `run it once, for example with \`sqlcmd -i ${written}\`, or add it to your migrations, split at the GO lines.`
      : tool
        ? `make an empty migration with ${tool}, and paste the SQL in.`
        : options?.database?.id === "kysely"
          ? "run it once on your database, or add it to your Kysely migrations."
          : `add it as a migration of its own, for example with ${empty.drizzle} or ${empty.prisma}, and paste the SQL in.`;
  io.out(`Wrote ${written}.\nNext: ${next}\n`);
  return 0;
}

async function requireInstance(
  values: Values,
  io: Io,
  command: string,
  needs: "checkpoints" | "retention" | "personalData" | null = "checkpoints",
): Promise<Opentrail | undefined> {
  const file = configFile(values, io);
  if (file === undefined) {
    io.err(`${NOT_FOUND}\n`);
    return undefined;
  }
  try {
    const audit = await loadInstance(file, io.cwd);
    if (needs === "personalData" && !audit.options.personalData) {
      io.err(`${command} needs personalData turned on: opentrail({ personalData: {} }), with OPENTRAIL_SECRET set.\n`);
      return undefined;
    }
    if (needs === "retention" && !audit.options.retention) {
      io.err(`${command} needs retention turned on: opentrail({ retention: { keep: "400d" } }).\n`);
      return undefined;
    }
    if (needs === "checkpoints" && !audit.options.checkpoints) {
      io.err(`${command} needs checkpoints turned on: opentrail({ checkpoints: {} }), with OPENTRAIL_SECRET set.\n`);
      return undefined;
    }
    return audit;
  } catch (error) {
    io.err(errorText(error));
    return undefined;
  }
}

async function checkpoint(values: Values, io: Io): Promise<number> {
  const audit = await requireInstance(values, io, "checkpoint");
  if (!audit) return 1;
  try {
    const { created, head } = await audit.checkpoint();
    if (created.length === 0) {
      const delay = audit.options.checkpoints?.delay;
      const age = delay === undefined ? "5m by default" : typeof delay === "number" ? `${delay} ms` : String(delay);
      io.out(
        head
          ? `No new events to cover. Checkpoint ${head.seq} is the newest.\n`
          : `No events to cover yet. Events are covered once they are older than checkpoints.delay (${age}).\n`,
      );
      return 0;
    }
    const events = created.reduce((n, c) => n + c.count, 0);
    const last = created[created.length - 1] as NonNullable<typeof head>;
    io.out(
      `Made ${created.length === 1 ? "1 checkpoint" : `${created.length} checkpoints`} over ${events} ${events === 1 ? "event" : "events"}.\n` +
        `Newest: checkpoint ${last.seq}, hash ${last.hash}\n`,
    );
    return 0;
  } catch (error) {
    io.err(errorText(error));
    return 1;
  }
}

async function verify(values: Values, io: Io): Promise<number> {
  const audit = await requireInstance(values, io, "verify");
  if (!audit) return 1;
  try {
    const report = await audit.verify(values.expect === undefined ? {} : { expect: values.expect });
    if (!report.ok) {
      io.err(`Verification failed.\n${report.problem?.message ?? ""}\n`);
      if (report.checkpoints > 0) {
        io.err(`Everything before it checked out: ${report.checkpoints} checkpoints and ${report.events} events.\n`);
      }
      return 1;
    }
    // Nothing was proved. A cron job must hear of it: someone may have deleted them all.
    if (!report.head) {
      io.err("There are no checkpoints. If you haven't made one yet, run `opentrail checkpoint` first.\n");
      return 1;
    }
    const accepted = report.accepted > 0 ? `, ${report.accepted} of them accepted late` : "";
    io.out(
      `Verified ${report.checkpoints} ${report.checkpoints === 1 ? "checkpoint" : "checkpoints"} and ${report.events} ${report.events === 1 ? "event" : "events"}${accepted}.\n` +
        `Covered up to ${report.coveredUntil?.toISOString()}. Newer events aren't covered yet.\n` +
        `Newest: checkpoint ${report.head.seq}, hash ${report.head.hash}\n` +
        (values.expect === undefined
          ? "Keep that hash outside the database, and pass it as --expect next time to also catch checkpoints deleted from the end.\n"
          : "Every hash you expected is in the chain.\n"),
    );
    return 0;
  } catch (error) {
    io.err(errorText(error));
    return 1;
  }
}

async function acceptLate(ids: string[], values: Values, io: Io): Promise<number> {
  if (ids.length === 0 || typeof values.reason !== "string" || values.reason.trim() === "") {
    io.err('Pass the ids verify named and why they are genuine: opentrail accept-late <id...> --reason "..."\n');
    return 1;
  }
  const audit = await requireInstance(values, io, "accept-late");
  if (!audit) return 1;
  try {
    const { revisions } = await audit.acceptLate({ events: ids, reason: values.reason });
    for (const r of revisions) {
      io.out(
        `Accepted ${r.events.length} ${r.events.length === 1 ? "event" : "events"} into checkpoint ${r.checkpoint}: ${r.events.join(", ")}\n`,
      );
    }
    io.out("Run `opentrail verify` to check everything again.\n");
    return 0;
  } catch (error) {
    io.err(errorText(error));
    return 1;
  }
}

async function prune(values: Values, io: Io): Promise<number> {
  const audit = await requireInstance(values, io, "prune", "retention");
  if (!audit) return 1;
  const dryRun = values["dry-run"] === true;
  // A dry run removes nothing, so it never asks. Without a terminal, as in a cron job, --yes says to go ahead.
  if (!dryRun && !values.yes) {
    if (!io.confirm) {
      io.err("Pruning can't be undone. Pass --yes to prune without asking, as a cron job must.\n");
      return 1;
    }
    const keep = audit.options.retention?.keep;
    if (
      !(await io.confirm(
        `Delete events older than ${String(keep)}, except those on legal hold or not yet sent to a sink? This can't be undone.`,
      ))
    )
      return 1;
  }
  try {
    let removed = 0;
    let report: Awaited<ReturnType<Opentrail["prune"]>>;
    if (dryRun) {
      report = await audit.prune({ dryRun: true });
      removed = report.removed;
    } else {
      // One call removes up to retention.maxEvents; keep going until it's done.
      do {
        report = await audit.prune();
        removed += report.removed;
      } while (report.ok && !report.done && report.removed > 0);
    }
    const events = (n: number) => `${n} ${n === 1 ? "event" : "events"}`;
    const before = report.cutoff.toISOString();
    let line = dryRun
      ? `Dry run: would remove ${events(removed)} from before ${before}. Nothing was removed.`
      : `Removed ${events(removed)} from before ${before}.`;
    if (dryRun && !report.done && report.ok) {
      line += ` That is one run's limit (retention.maxEvents); more would go on the next.`;
    }
    if (!report.ok) {
      io.err(
        `${line}\n${dryRun ? "A real run would stop" : "Stopped"}: ${report.problem?.message ?? ""}\nRun \`opentrail verify\` to see what changed.\n`,
      );
      return 1;
    }
    let text = `${line}\n`;
    const { held, undelivered } = report;
    if (held > 0)
      text += `${dryRun ? "Would keep" : "Kept"} ${held} old ${held === 1 ? "event" : "events"} on legal hold.\n`;
    if (undelivered > 0) {
      const sinks = Object.entries(report.undeliveredBySink)
        .map(([id, n]) => `${id}: ${n}`)
        .join(", ");
      text += `${dryRun ? "Would keep" : "Kept"} ${undelivered} old ${undelivered === 1 ? "event" : "events"} a sink hasn't sent yet (${sinks}). They go once sent; \`opentrail health\` shows each sink's lag.\n`;
    }
    if (report.waiting)
      text += "Some old events aren't covered by a checkpoint yet. Run `opentrail checkpoint`, then prune again.\n";
    io.out(text);
    return 0;
  } catch (error) {
    io.err(errorText(error));
    return 1;
  }
}

/** "1m 30s" style text for a lag in milliseconds. */
function lagText(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

async function health(values: Values, io: Io): Promise<number> {
  const audit = await requireInstance(values, io, "health", null);
  if (!audit) return 1;
  try {
    const raw = values["behind-after"];
    const behindAfter = raw === undefined ? undefined : /^\d+$/.test(raw) ? Number(raw) : raw;
    const report = await audit.deliveryHealth(
      behindAfter === undefined ? {} : { behindAfter: behindAfter as Duration },
    );
    if (values.json) {
      io.out(`${JSON.stringify(report, null, 2)}\n`);
      return report.ok ? 0 : 1;
    }
    if (report.sinks.length === 0) {
      io.out("There are no sink plugins to deliver to.\n");
      return 0;
    }
    const rows = report.sinks.map((s) => {
      const pending = `${s.pending}${s.morePending ? "+" : ""}`;
      let note = s.started ? "" : "not started yet";
      if (s.status === "failing") {
        note = `${s.failures} failed ${s.failures === 1 ? "try" : "tries"}: ${s.lastError ?? "unknown error"}`;
        if (s.retryAt) note += ` (next try ${s.retryAt.toISOString()})`;
      }
      return [s.id, s.status, lagText(s.lag), pending, note];
    });
    const head = ["Sink", "Status", "Lag", "Waiting", ""];
    const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] as string).length)));
    const line = (cells: string[]) =>
      cells
        .map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i] as number)))
        .join("  ")
        .trimEnd();
    const text = [line(head), ...rows.map(line)].join("\n");
    if (report.ok) io.out(`${text}\n`);
    else io.err(`${text}\n`);
    return report.ok ? 0 : 1;
  } catch (error) {
    io.err(errorText(error));
    return 1;
  }
}

function secret(io: Io): number {
  io.out(`OPENTRAIL_SECRET=${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}\n`);
  io.err(
    "opentrail() reads OPENTRAIL_SECRET from the environment: keep it out of the database and out of git. Every service that shares context headers or personal data needs the same one.\n",
  );
  return 0;
}

async function keygen(io: Io): Promise<number> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const base64 = async (format: "pkcs8" | "spki", key: CryptoKey) =>
    Buffer.from(await crypto.subtle.exportKey(format, key)).toString("base64");
  io.out(
    `OPENTRAIL_CHECKPOINT_PRIVATE_KEY=${await base64("pkcs8", pair.privateKey)}\nOPENTRAIL_CHECKPOINT_PUBLIC_KEY=${await base64("spki", pair.publicKey)}\n`,
  );
  io.err(
    "Pass the private key as checkpoints.privateKey and keep it out of the database. Give auditors the public key, as checkpoints.publicKey: they can verify the log, but not sign it.\n",
  );
  return 0;
}

async function erase(ids: string[], values: Values, io: Io): Promise<number> {
  const [subjectId] = ids;
  if (ids.length !== 1 || !subjectId) {
    io.err("Pass the id of one person to erase: opentrail erase user_123\n");
    return 1;
  }
  const audit = await requireInstance(values, io, "erase", "personalData");
  if (!audit) return 1;
  try {
    if (!values.yes) {
      if (!io.confirm) {
        io.err("Erasing can't be undone. Pass --yes to erase without asking.\n");
        return 1;
      }
      const question = `Erase ${subjectId}? Their names, IP addresses, changes and metadata can't be read again.`;
      if (!(await io.confirm(question))) {
        io.out("Nothing was changed.\n");
        return 1;
      }
    }
    const result = await audit.erase(subjectId, {
      ...(values.reason !== undefined ? { reason: values.reason } : {}),
      ...(values["ignore-holds"] ? { ignoreHolds: true } : {}),
    });
    io.out(
      result.alreadyErased
        ? `${subjectId} was already erased on ${result.erasedAt.toISOString()}.\n`
        : `Erased ${subjectId}. Their events stay, so \`opentrail verify\` still passes.\n`,
    );
    return 0;
  } catch (error) {
    io.err(errorText(error));
    return 1;
  }
}

async function rewrapKeys(values: Values, io: Io): Promise<number> {
  const audit = await requireInstance(values, io, "rewrap-keys", "personalData");
  if (!audit) return 1;
  try {
    const { checked, rewrapped } = await audit.rewrapKeys();
    io.out(
      `Rewrapped ${rewrapped} of ${checked} keys. Every key opens with the first secret now, so the others can be removed from the secret option.\n`,
    );
    return 0;
  } catch (error) {
    io.err(errorText(error));
    return 1;
  }
}

async function exportEvents(values: Values, io: Io): Promise<number> {
  const format = values.format ?? "csv";
  if (format !== "csv" && format !== "ndjson") {
    io.err("Pass --format csv or --format ndjson.\n");
    return 1;
  }
  const filters: { organizationId?: string; from?: Date; to?: Date } = {};
  if (values.organization !== undefined) filters.organizationId = values.organization;
  for (const key of ["from", "to"] as const) {
    const v = values[key];
    if (v === undefined) continue;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) {
      io.err(`--${key} must be an ISO date, such as 2026-01-31.\n`);
      return 1;
    }
    filters[key] = d;
  }
  const output = values.output ?? `./audit-export.${format}`;
  const file = output === "-" ? undefined : outputFile(output, values, io);
  if (file === null) return 1;
  const audit = await requireInstance(values, io, "export", null);
  if (!audit) return 1;
  try {
    const stream = await audit.export({ format, ...filters });
    if (file === undefined) {
      const decoder = new TextDecoder();
      for await (const chunk of stream) await io.out(decoder.decode(chunk, { stream: true }));
      return 0;
    }
    await writeStream(file, stream);
    io.out(`Wrote ${relative(io.cwd, file)}.\n`);
    return 0;
  } catch (error) {
    io.err(errorText(error));
    return 1;
  }
}

function isInstance(value: unknown): value is Opentrail {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { log?: unknown }).log === "function" &&
    typeof (value as { options?: unknown }).options === "object"
  );
}

/** --config, or else the config found in the project. */
function configFile(values: Values, io: Io): string | undefined {
  return values.config !== undefined ? resolve(io.cwd, values.config) : findConfig(io.cwd);
}

/** A new project has no Prisma client until `prisma generate` has run once, and the error only names a file. */
function prismaHint(message: string): string {
  const missing = /Cannot find module '([^']+)'/.exec(message)?.[1];
  // A path, not a package such as @prisma/client, which has to be installed.
  if (!missing || !/^(\.|@\/|~\/|#)/.test(missing) || !/prisma/i.test(missing)) return "";
  return "\nThat looks like your Prisma client. Run `npx prisma generate` to create it, and import it from the folder that `output` names in your schema.prisma.";
}

/** Imports the app's file and returns its opentrail() instance. */
async function loadInstance(file: string, cwd: string): Promise<Opentrail> {
  const name = shown(file, cwd);
  if (!existsSync(file)) throw new Error(`Couldn't find the config file ${name}.`);
  loadEnv(cwd);
  let mod: Record<string, unknown>;
  try {
    mod = await whileLoadingForCli(() => importConfig(file, cwd));
  } catch (error) {
    const { message } = error as Error;
    throw new Error(`Couldn't load ${name}: ${message}${prismaHint(message)}`);
  }
  const fallback = mod.default as Record<string, unknown> | undefined;
  const candidates = [mod.audit, fallback?.audit, fallback, mod, ...Object.values(mod)];
  const found = candidates.find(isInstance);
  if (!found) {
    throw new Error(`${name} doesn't export an opentrail() instance. Export it as \`audit\` or as the default export.`);
  }
  return found;
}

function parse(argv: string[]) {
  // A hash can start with a dash, which parseArgs would take for another option.
  const args: string[] = [];
  for (const arg of argv) {
    if (args[args.length - 1] === "--expect") args[args.length - 1] = `--expect=${arg}`;
    else args.push(arg);
  }
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      adapter: { type: "string" },
      provider: { type: "string" },
      table: { type: "string" },
      model: { type: "string" },
      config: { type: "string" },
      output: { type: "string", short: "o" },
      force: { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      format: { type: "string" },
      organization: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      "behind-after": { type: "string" },
      json: { type: "boolean" },
      "dry-run": { type: "boolean" },
      reason: { type: "string" },
      expect: { type: "string", multiple: true },
      "ignore-holds": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
}
