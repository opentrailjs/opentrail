import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { run } from "../../src/cli/run";
import { opentrail } from "../../src/opentrail";
import { prismaAdapter } from "../../src/prisma";

function io(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  return { cwd, out: (t: string) => void out.push(t), err: (t: string) => void err.push(t), stdout: out, stderr: err };
}

describe("opentrail generate", () => {
  it("writes the Drizzle schema file", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const t = io(cwd);
    expect(await run(["generate", "--provider", "pg", "--output", "db/audit.ts", "--table", "audit_log"], t)).toBe(0);
    const source = readFileSync(join(cwd, "db/audit.ts"), "utf8");
    expect(source).toContain('pgTable(\n  "audit_log"');
    expect(t.stdout.join("")).toContain("drizzle-kit generate");
  });

  it("writes the Prisma model file", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const t = io(cwd);
    expect(await run(["generate", "--adapter", "prisma", "--provider", "pg", "--table", "audit_log"], t)).toBe(0);
    const source = readFileSync(join(cwd, "audit-model.prisma"), "utf8");
    expect(source).toContain("model AuditLog {");
    expect(source).toContain('@@map("audit_log")');
    expect(t.stdout.join("")).toContain("prisma migrate dev");
    // Prisma 7's migrate dev doesn't regenerate the client, which needs the model before the app starts.
    expect(t.stdout.join("")).toContain("then `npx prisma generate`");
    const named = io(cwd);
    expect(
      await run(["generate", "--adapter", "prisma", "--provider", "mysql", "--model", "Audit", "-o", "-"], named),
    ).toBe(0);
    expect(named.stdout.join("")).toContain("model Audit {");
  });

  it("prints the collation SQL a Prisma migration on MySQL needs", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const t = io(cwd);
    expect(await run(["generate", "--adapter", "prisma", "--provider", "mysql", "--table", "team_audit"], t)).toBe(0);
    const out = t.stdout.join("");
    expect(out).toContain("--create-only");
    expect(out).toContain("ALTER TABLE `team_audit`");
    expect(out).toContain("MODIFY `idempotency_key` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL;");
    expect(readFileSync(join(cwd, "audit-model.prisma"), "utf8")).toContain("/// MySQL compares text ignoring case");
    const pg = io(cwd);
    expect(await run(["generate", "--adapter", "prisma", "--provider", "pg", "-o", "pg.prisma"], pg)).toBe(0);
    expect(pg.stdout.join("")).not.toContain("ALTER TABLE");
    expect(readFileSync(join(cwd, "pg.prisma"), "utf8")).not.toContain("MySQL");
  });

  it("prints to the terminal with --output -", async () => {
    const t = io(tmpdir());
    expect(await run(["generate", "--provider", "sqlite", "--output", "-"], t)).toBe(0);
    expect(t.stdout.join("")).toContain("sqliteTable(");
  });

  it("won't overwrite a file without --force", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    writeFileSync(join(cwd, "audit-schema.ts"), "mine");
    const t = io(cwd);
    expect(await run(["generate", "--provider", "mysql"], t)).toBe(1);
    expect(readFileSync(join(cwd, "audit-schema.ts"), "utf8")).toBe("mine");
    expect(await run(["generate", "--provider", "mysql", "--force"], io(cwd))).toBe(0);
    expect(readFileSync(join(cwd, "audit-schema.ts"), "utf8")).toContain("mysqlTable(");
  });

  it("takes postgresql as pg, and gives long MySQL strings a text column", async () => {
    const t = io(tmpdir());
    expect(await run(["generate", "--adapter", "prisma", "--provider", "postgresql", "-o", "-"], t)).toBe(0);
    expect(t.stdout.join("")).toContain("@db.Timestamptz(3)");
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const src = join(__dirname, "../../src");
    writeFileSync(
      join(cwd, "audit.mjs"),
      `import { opentrail } from ${JSON.stringify(join(src, "index.ts"))};
import { memoryAdapter } from ${JSON.stringify(join(src, "adapters/memory.ts"))};
export const audit = opentrail({ database: memoryAdapter(), retention: { keep: "365d" } });
`,
    );
    // A hold's reason can be long; only indexed strings are varchar(255).
    for (const adapter of ["kysely", "drizzle", "prisma"]) {
      const mysql = io(cwd);
      const args = ["generate", "--adapter", adapter, "--provider", "mysql", "--config", "audit.mjs", "-o", "-"];
      expect(await run(args, mysql)).toBe(0);
      expect(mysql.stdout.join("")).toMatch(/`reason` text|reason: text\("reason"\)|reason\s+String\s+@db\.Text/);
    }
  });

  it("explains bad input", async () => {
    const t = io(tmpdir());
    expect(await run(["generate"], t)).toBe(1);
    expect(await run(["generate", "--provider", "oracle"], t)).toBe(1);
    expect(await run(["generate", "--provider", "pg", "--adapter", "typeorm"], t)).toBe(1);
    expect(await run(["generate", "--provider", "pg", "--model", "Audit", "-o", "-"], t)).toBe(1);
    expect(
      await run(["generate", "--adapter", "prisma", "--provider", "pg", "--model", "bad name", "-o", "-"], t),
    ).toBe(1);
    expect(await run(["generate", "--provider", "pg", "--table", "bad-name", "-o", "-"], t)).toBe(1);
    expect(await run(["migrate"], t)).toBe(1);
    expect(await run(["--nope"], t)).toBe(1);
    expect(t.stderr.join("")).toContain("Pass --provider");
    expect(await run(["--help"], io(tmpdir()))).toBe(0);
  });
  describe("--config", () => {
    const config = `
export const audit = {
  log() {},
  options: {
    plugins: [
      { id: "region", schema: { region: { type: "string", required: true, index: true } } },
      { id: "webhook", sink: { send: async () => {} } },
    ],
  },
};
`;

    it("adds the plugins' columns and the delivery table, for Drizzle and Prisma", async () => {
      const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
      writeFileSync(join(cwd, "audit.mjs"), config);
      const drizzle = io(cwd);
      expect(await run(["generate", "--provider", "pg", "--config", "audit.mjs", "-o", "-"], drizzle)).toBe(0);
      const source = drizzle.stdout.join("");
      expect(source).toContain('region: text("region").notNull()');
      expect(source).toContain("export const auditDelivery = pgTable(");
      const prisma = io(cwd);
      expect(
        await run(["generate", "--adapter", "prisma", "--provider", "pg", "--config", "audit.mjs", "-o", "-"], prisma),
      ).toBe(0);
      expect(prisma.stdout.join("")).toContain("model AuditDelivery {");
      expect(prisma.stdout.join("")).toContain('@@index([region], map: "audit_event_region_idx")');
    });

    it("uses the adapter, database, model and table in --config", async () => {
      const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
      const adapter = (id: string, provider: string, extra = "") =>
        `export const audit = { log() {}, options: { database: { id: "${id}", tableName: "team_audit", schema: { provider: "${provider}"${extra}, generate() {} } } } };\n`;
      writeFileSync(join(cwd, "prisma.mjs"), adapter("prisma", "mysql", ', model: "TeamLog"'));
      const prisma = io(cwd);
      expect(await run(["generate", "--config", "prisma.mjs", "-o", "-"], prisma)).toBe(0);
      const model = prisma.stdout.join("");
      expect(model).toContain("model TeamLog {");
      expect(model).toContain('@@map("team_audit")');
      expect(model).toContain("/// MySQL compares text ignoring case");

      writeFileSync(join(cwd, "kysely.mjs"), adapter("kysely", "mssql"));
      const kysely = io(cwd);
      expect(await run(["generate", "--config", "kysely.mjs", "-o", "-"], kysely)).toBe(0);
      expect(kysely.stdout.join("")).toContain("CREATE TABLE [team_audit]");
      const guard = io(cwd);
      expect(await run(["guard", "--config", "kysely.mjs", "-o", "-"], guard)).toBe(0);
      expect(guard.stdout.join("")).toContain("CREATE OR ALTER TRIGGER [team_audit_append_only]");

      // The same values as flags are fine; different ones are a mistake.
      const same = io(cwd);
      expect(
        await run(
          [
            "generate",
            "--config",
            "prisma.mjs",
            "--adapter",
            "prisma",
            "--provider",
            "mysql",
            "--model",
            "TeamLog",
            "-o",
            "-",
          ],
          same,
        ),
      ).toBe(0);
      const wrong = io(cwd);
      expect(await run(["generate", "--config", "prisma.mjs", "--adapter", "drizzle", "-o", "-"], wrong)).toBe(1);
      expect(await run(["generate", "--config", "prisma.mjs", "--provider", "pg", "-o", "-"], wrong)).toBe(1);
      expect(await run(["generate", "--config", "prisma.mjs", "--model", "Audit", "-o", "-"], wrong)).toBe(1);
      expect(await run(["guard", "--config", "kysely.mjs", "--provider", "pg", "-o", "-"], wrong)).toBe(1);
      const err = wrong.stderr.join("");
      expect(err).toContain('--adapter is "drizzle", but the adapter in your config is "prisma". Leave out --adapter.');
      expect(err).toContain('--provider is "pg", but the adapter in your config is for "mysql". Leave out --provider.');
      expect(err).toContain('--model is "Audit", but the adapter in your config uses "TeamLog". Leave out --model.');
      expect(err).toContain('--provider is "pg", but the adapter in your config is for "mssql". Leave out --provider.');
    });

    it("writes the Prisma model for a config whose client doesn't have it yet", async () => {
      // A new app's client has no AuditEvent model until generate writes it: loading the config must not stop on that.
      const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
      const src = (file: string) => pathToFileURL(join(import.meta.dirname, "../../src", file)).href;
      writeFileSync(
        join(cwd, "audit.mjs"),
        `import { opentrail } from ${JSON.stringify(src("opentrail.ts"))};
import { prismaAdapter } from ${JSON.stringify(src("prisma/index.ts"))};
const prisma = { _activeProvider: "sqlite" };
export const audit = opentrail({ database: prismaAdapter(prisma) });
`,
      );
      const t = io(cwd);
      expect(await run(["generate", "-o", "-"], t)).toBe(0);
      expect(t.stderr.join("")).toBe("");
      expect(t.stdout.join("")).toContain("model AuditEvent {");
      expect(t.stdout.join("")).toContain('@@map("audit_event")');

      // In the app it still fails at startup, with the command that fixes it.
      expect(() => prismaAdapter({ _activeProvider: "sqlite" })).toThrow(
        'The Prisma client has no "AuditEvent" model. Add it with `npx opentrail generate`',
      );
    });

    it("explains a missing file or a file with no instance", async () => {
      const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
      writeFileSync(join(cwd, "empty.mjs"), "export const nothing = 1;\n");
      const missing = io(cwd);
      expect(await run(["generate", "--provider", "pg", "--config", "nope.mjs", "-o", "-"], missing)).toBe(1);
      expect(missing.stderr.join("")).toContain("Couldn't find the config file");
      const empty = io(cwd);
      expect(await run(["generate", "--provider", "pg", "--config", "empty.mjs", "-o", "-"], empty)).toBe(1);
      expect(empty.stderr.join("")).toContain("doesn't export an opentrail() instance");
    });
  });
});

describe("opentrail guard", () => {
  it("writes the guard SQL, with plugin columns and the checkpoint table from --config", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const t = io(cwd);
    expect(await run(["guard", "--provider", "pg"], t)).toBe(0);
    const source = readFileSync(join(cwd, "audit-guard.sql"), "utf8");
    expect(source).toContain('CREATE TRIGGER "audit_event_append_only" BEFORE UPDATE OR DELETE ON "audit_event"');
    expect(t.stdout.join("")).toContain("migration of its own");

    writeFileSync(
      join(cwd, "audit.mjs"),
      `export const audit = { log() {}, options: { plugins: [{ id: "r", schema: { region: { type: "string" } } }], secret: "x", checkpoints: { tableName: "proof" } } };\n`,
    );
    const mysql = io(cwd);
    expect(await run(["guard", "--provider", "mysql", "--config", "audit.mjs", "-o", "-"], mysql)).toBe(0);
    const sql = mysql.stdout.join("");
    expect(sql).toContain("CAST(OLD.`region` AS BINARY) <=> CAST(NEW.`region` AS BINARY)");
    expect(sql).toContain("CREATE TRIGGER `proof_no_delete` BEFORE DELETE ON `proof`");
    expect(sql).toContain("log_bin_trust_function_creators");

    const mssql = io(cwd);
    expect(await run(["guard", "--provider", "mssql", "--config", "audit.mjs", "--force"], mssql)).toBe(0);
    const tsql = readFileSync(join(cwd, "audit-guard.sql"), "utf8");
    expect(tsql).toContain("CREATE OR ALTER TRIGGER [proof_append_only] ON [proof] AFTER UPDATE, DELETE AS");
    expect(mssql.stdout.join("")).toContain("sqlcmd");
  });

  it("writes the generated schemas and the guard with the config's renamed columns", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    // An adapter with renamed event columns, and a checkpoint table with a renamed id.
    const config = (adapter: string, provider = "pg") => `export const audit = { log() {}, options: {
  database: { id: "${adapter}", tableName: "audit_events", fields: { occurredAt: "created_at", id: "event_id", region: "area" }, schema: { provider: "${provider}", generate() {} } },
  plugins: [{ id: "r", schema: { region: { type: "string", index: true } } }],
  secret: "x",
  checkpoints: { tableName: "proof", fields: { id: "proof_id" } },
  retention: { keep: "365d" },
} };\n`;
    writeFileSync(join(cwd, "audit.mjs"), config("drizzle"));
    writeFileSync(join(cwd, "prisma.mjs"), config("prisma"));
    writeFileSync(join(cwd, "kysely.mjs"), config("kysely"));
    for (const provider of ["sqlite", "mysql", "mssql"])
      writeFileSync(join(cwd, `${provider}.mjs`), config("kysely", provider));
    const drizzle = io(cwd);
    expect(await run(["generate", "--config", "audit.mjs", "-o", "-"], drizzle)).toBe(0);
    const source = drizzle.stdout.join("");
    expect(source).toContain('occurredAt: timestamp("created_at"');
    expect(source).toContain('region: text("area")');
    expect(source).toContain('index("audit_events_area_idx")');
    expect(source).toContain('id: text("proof_id").primaryKey()');
    const prisma = io(cwd);
    expect(await run(["generate", "--config", "prisma.mjs", "-o", "-"], prisma)).toBe(0);
    expect(prisma.stdout.join("")).toMatch(/occurredAt +DateTime +@map\("created_at"\)/);
    const kysely = io(cwd);
    expect(await run(["generate", "--config", "kysely.mjs", "-o", "-"], kysely)).toBe(0);
    expect(kysely.stdout.join("")).toContain('"created_at" timestamp(3) with time zone NOT NULL');

    const pg = io(cwd);
    expect(await run(["guard", "--provider", "pg", "--config", "audit.mjs", "-o", "-"], pg)).toBe(0);
    expect(pg.stdout.join("")).toContain(`OLD."created_at" < clock_timestamp()`);
    const sqlite = io(cwd);
    expect(await run(["guard", "--config", "sqlite.mjs", "-o", "-"], sqlite)).toBe(0);
    expect(sqlite.stdout.join("")).toContain(`WHEN NOT (OLD."event_id" < printf(`);
    expect(sqlite.stdout.join("")).toContain(`WHERE "proof_id" = NEW."proof_id"`);
    const mysql = io(cwd);
    expect(await run(["guard", "--config", "mysql.mjs", "-o", "-"], mysql)).toBe(0);
    expect(mysql.stdout.join("")).toContain("CAST(OLD.`area` AS BINARY) <=> CAST(NEW.`area` AS BINARY)");
    expect(mysql.stdout.join("")).toContain("IF NOT (OLD.`created_at` < UTC_TIMESTAMP(3)");
    const mssql = io(cwd);
    expect(await run(["guard", "--config", "mssql.mjs", "-o", "-"], mssql)).toBe(0);
    expect(mssql.stdout.join("")).toContain("SELECT TOP 0 [proof_id] INTO [proof_no_truncate] FROM [proof];");
    expect(mssql.stdout.join("")).toContain("WHERE NOT ([created_at] <");
  });

  it("explains bad input", async () => {
    const t = io(tmpdir());
    expect(await run(["guard"], t)).toBe(1);
    expect(await run(["guard", "--provider", "pg", "--adapter", "prisma", "-o", "-"], t)).toBe(1);
    expect(await run(["guard", "--provider", "pg", "--table", "bad-name", "-o", "-"], t)).toBe(1);
    expect(t.stderr.join("")).toContain("leave out --adapter");
  });
});

describe("finding the config", () => {
  const src = join(__dirname, "../../src");
  const SECRET = "a-secret-from-dotenv-of-at-least-32-chars";

  afterEach(() => {
    // The CLI loads .env into this process, as it would into its own.
    delete process.env.OPENTRAIL_SECRET;
    delete process.env.AUDIT_TABLE;
  });

  /** A project with these files, written under a new folder. */
  function project(files: Record<string, string>) {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, name)), { recursive: true });
      writeFileSync(join(cwd, name), text);
    }
    return cwd;
  }

  /** A TypeScript config that imports its database through a tsconfig path alias, with no extension. */
  const app = (path: string) => ({
    "tsconfig.json": `{
  // Comments and trailing commas, as tsconfig allows.
  "extends": "./tsconfig.base.json",
  "compilerOptions": { "strict": true, },
}`,
    "tsconfig.base.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./src/*"], "#db": ["./src/db.ts"] } } }`,
    "src/db.ts": `import { memoryAdapter } from ${JSON.stringify(join(src, "adapters/memory.ts"))};
export const database: ReturnType<typeof memoryAdapter> = memoryAdapter();
`,
    "src/region.ts": `export const region: string = "eu";\n`,
    [path]: `import { opentrail } from ${JSON.stringify(join(src, "index.ts"))};
import { database } from "#db";
import { region } from "@/region";
export { region };
export const audit = opentrail({ database, checkpoints: { delay: 0 } });
`,
    ".env": `OPENTRAIL_SECRET=${SECRET}\n`,
  });

  it.each([
    "audit.ts",
    "lib/audit.ts",
    "src/lib/audit.ts",
    "app/lib/audit.ts",
    "utils/audit.ts",
    "server/audit.ts",
    "src/server/audit.ts",
    "lib/server/audit.ts",
    "audit/index.ts",
  ])("finds %s by itself, with path aliases and the secret from .env", async (path) => {
    const cwd = project(app(path));
    const t = io(cwd);
    expect(await run(["checkpoint"], t)).toBe(0);
    expect(t.stdout.join("")).toContain("No events to cover yet");
  });

  it("leaves nothing in the cache other tools read, such as Better Auth's CLI", async () => {
    // jiti names a cached file after the file and its text, whoever wrote it. Better Auth's CLI puts real
    // paths in it where ours leaves `@/db`, so with one cache it failed on every file we had read first.
    const cached = (cwd: string, name: string) =>
      [join(tmpdir(), "jiti"), join(cwd, "node_modules/.cache/jiti")].flatMap((dir) =>
        existsSync(dir) ? readdirSync(dir).filter((file) => file.includes(name)) : [],
      );
    const name = `config-${randomUUID()}`;
    const cwd = project(app(`lib/${name}.ts`));
    expect(await run(["checkpoint", "--config", `lib/${name}.ts`], io(cwd))).toBe(0);
    expect(cached(cwd, name)).toEqual([]);

    // And this is where jiti would have put it.
    const { createJiti } = await import("jiti");
    writeFileSync(join(cwd, `lib/${name}.ts`), "export const answer: number = 42;\n");
    await createJiti(pathToFileURL(cwd).href).import(join(cwd, `lib/${name}.ts`));
    expect(cached(cwd, name)).toHaveLength(1);
    for (const file of cached(cwd, name)) rmSync(join(tmpdir(), "jiti", file), { force: true });
  });

  it("reads .env.local before .env, and the shell's environment before both", async () => {
    const config = `export const audit = { log() {}, options: { database: { id: "kysely", tableName: process.env.AUDIT_TABLE, schema: { provider: "pg" } } } };\n`;
    const cwd = project({
      "lib/audit.ts": config,
      ".env": "AUDIT_TABLE=from_env\n",
      ".env.local": "AUDIT_TABLE=from_env_local\n",
    });
    const local = io(cwd);
    // generate uses the adapter in the config it found: Kysely SQL here, without --adapter.
    expect(await run(["generate", "-o", "-"], local)).toBe(0);
    expect(local.stdout.join("")).toContain('CREATE TABLE "from_env_local"');

    delete process.env.AUDIT_TABLE;
    rmSync(join(cwd, ".env.local"));
    const env = io(cwd);
    expect(await run(["generate", "-o", "-"], env)).toBe(0);
    expect(env.stdout.join("")).toContain('CREATE TABLE "from_env"');

    process.env.AUDIT_TABLE = "from_shell";
    const shell = io(cwd);
    expect(await run(["generate", "-o", "-"], shell)).toBe(0);
    expect(shell.stdout.join("")).toContain('CREATE TABLE "from_shell"');
  });

  it("loads a config that imports server-only, as a Next.js app's does", async () => {
    const cwd = project({
      ...app("lib/audit.ts"),
      "node_modules/server-only/package.json": JSON.stringify({
        name: "server-only",
        exports: { ".": { "react-server": "./empty.js", default: "./index.js" } },
      }),
      "node_modules/server-only/index.js":
        'throw new Error("This module cannot be imported from a Client Component module. It should only be used from a Server Component.");\n',
      "node_modules/server-only/empty.js": "",
    });
    const config = join(cwd, "lib/audit.ts");
    writeFileSync(config, `import "server-only";\n${readFileSync(config, "utf8")}`);
    const t = io(cwd);
    expect(await run(["checkpoint"], t)).toBe(0);
  });

  it("says where it looked when there is no config, and why one didn't load", async () => {
    const none = io(project({}));
    expect(await run(["verify"], none)).toBe(1);
    const err = none.stderr.join("");
    expect(err).toContain("Couldn't find your audit config");
    expect(err).toContain("lib/audit.ts");
    expect(err).toContain("--config");

    const broken = project({ "lib/audit.ts": 'import { nothing } from "./missing";\nexport const audit = nothing;\n' });
    const t = io(broken);
    expect(await run(["verify"], t)).toBe(1);
    expect(t.stderr.join("")).toMatch(/Couldn't load .*audit\.ts/);
  });

  it("says how to add the guard with the project's own tool", async () => {
    const next = async (id: string, provider = "pg") => {
      const config = `export const audit = { log() {}, options: { database: { id: "${id}", tableName: "audit_event", schema: { provider: "${provider}" } } } };\n`;
      const t = io(project({ "audit.mjs": config }));
      expect(await run(["guard", "--config", "audit.mjs"], t)).toBe(0);
      return t.stdout.join("");
    };
    const drizzle = await next("drizzle");
    expect(drizzle).toContain("npx drizzle-kit generate --custom");
    expect(drizzle).not.toContain("prisma");
    const prisma = await next("prisma");
    expect(prisma).toContain("npx prisma migrate dev --create-only");
    expect(prisma).not.toContain("drizzle");
    const kysely = await next("kysely");
    expect(kysely).toContain("Kysely migrations");
    expect(kysely).not.toMatch(/drizzle|prisma/);
    expect(await next("kysely", "mssql")).toContain("sqlcmd");
  });

  it("says how to make a Prisma client that isn't there yet", async () => {
    const load = async (from: string) => {
      const t = io(
        project({
          "lib/audit.ts": 'import { prisma } from "./prisma";\nexport const audit = prisma;\n',
          "lib/prisma.ts": `import { PrismaClient } from "${from}";\nexport const prisma = new PrismaClient();\n`,
        }),
      );
      expect(await run(["generate"], t)).toBe(1);
      return t.stderr.join("");
    };
    const missing = await load("../generated/prisma/client");
    expect(missing).toContain("Cannot find module '../generated/prisma/client'");
    expect(missing).toContain("npx prisma generate");
    expect(missing).toContain("`output`");
    // Another file that isn't there has nothing to do with Prisma.
    expect(await load("../other/client")).not.toContain("prisma generate");
  });

  it("prefers --config to the one it would find", async () => {
    const cwd = project({
      "lib/audit.mjs":
        'export const audit = { log() {}, options: { database: { id: "kysely", tableName: "found", schema: { provider: "pg" } } } };\n',
      "other.mjs":
        'export default { log() {}, options: { database: { id: "kysely", tableName: "given", schema: { provider: "pg" } } } };\n',
    });
    const t = io(cwd);
    expect(await run(["generate", "--config", "other.mjs", "-o", "-"], t)).toBe(0);
    expect(t.stdout.join("")).toContain('CREATE TABLE "given"');
  });
});

describe("opentrail checkpoint and verify", () => {
  const src = join(__dirname, "../../src");
  const config = `
import { opentrail } from ${JSON.stringify(join(src, "index.ts"))};
import { memoryAdapter } from ${JSON.stringify(join(src, "adapters/memory.ts"))};
// The CLI imports this file itself, as a separate module: it shares the test's database through globalThis.
export const database = ((globalThis.__cliShared ??= {})[decodeURIComponent(import.meta.url)] ??= memoryAdapter());
export const audit = opentrail({
  database,
  secret: "a-checkpoint-secret-of-at-least-32-chars", checkpoints: { delay: 0 },
});
`;

  it("makes checkpoints, verifies them and reports a change", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const file = join(cwd, "audit.mjs");
    writeFileSync(file, config);
    const { audit, database } = await import(file);

    const empty = io(cwd);
    expect(await run(["verify", "--config", "audit.mjs"], empty)).toBe(1);
    expect(empty.stderr.join("")).toContain("There are no checkpoints.");

    for (let i = 0; i < 3; i++) await audit.log({ action: "invoice.updated" });
    await new Promise((r) => setTimeout(r, 5));
    const made = io(cwd);
    expect(await run(["checkpoint", "--config", "audit.mjs"], made)).toBe(0);
    expect(made.stdout.join("")).toContain("Made 1 checkpoint over 3 events.");
    const again = io(cwd);
    expect(await run(["checkpoint", "--config", "audit.mjs"], again)).toBe(0);
    expect(again.stdout.join("")).toContain("No new events to cover");

    const ok = io(cwd);
    expect(await run(["verify", "--config", "audit.mjs"], ok)).toBe(0);
    expect(ok.stdout.join("")).toContain("Verified 1 checkpoint and 3 events.");
    const hash = /hash (\S+)/.exec(ok.stdout.join(""))?.[1] as string;
    const kept = io(cwd);
    expect(await run(["verify", "--config", "audit.mjs", "--expect", hash], kept)).toBe(0);
    expect(kept.stdout.join("")).toContain("Every hash you expected is in the chain.");
    const gone = io(cwd);
    expect(await run(["verify", "--config", "audit.mjs", "--expect", hash, "--expect", "another"], gone)).toBe(1);
    expect(gone.stderr.join("")).toContain("No checkpoint has the hash another you kept.");
    // A hash is base64url, so one in 64 starts with a dash.
    const dash = io(cwd);
    expect(await run(["verify", "--config", "audit.mjs", "--expect", "-kept"], dash)).toBe(1);
    expect(dash.stderr.join("")).toContain("No checkpoint has the hash -kept you kept.");

    database.events[1].action = "invoice.deleted";
    const bad = io(cwd);
    expect(await run(["verify", "--config", "audit.mjs"], bad)).toBe(1);
    expect(bad.stderr.join("")).toContain("Verification failed.");
    expect(bad.stderr.join("")).toContain(database.events[1].id);
  });

  it("says how old events must be before a checkpoint covers them", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    for (const [name, delay, says] of [
      ["set.mjs", '"10m"', "older than checkpoints.delay (10m)"],
      ["ms.mjs", "90000", "older than checkpoints.delay (90000 ms)"],
      ["default.mjs", "undefined", "older than checkpoints.delay (5m by default)"],
    ] as const) {
      writeFileSync(join(cwd, name), config.replace("delay: 0", `delay: ${delay}`));
      const out = io(cwd);
      expect(await run(["checkpoint", "--config", name], out)).toBe(0);
      expect(out.stdout.join("")).toContain(says);
    }
  });

  it("accepts a late event with a reason, after which verify passes", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const file = join(cwd, "audit.mjs");
    writeFileSync(file, config);
    const { audit, database } = await import(file);
    for (let i = 0; i < 3; i++) await audit.log({ action: "invoice.updated" });
    await new Promise((r) => setTimeout(r, 5));
    await audit.checkpoint();
    // A transaction that began before the checkpoint commits now, with an id inside its range.
    const first = database.events[0];
    const late = { ...structuredClone(first), id: `${first.id.slice(0, 19)}0000-000000000000` };
    database.events.unshift(late);

    const failed = io(cwd);
    expect(await run(["verify", "--config", "audit.mjs"], failed)).toBe(1);
    expect(failed.stderr.join("")).toContain(`opentrail accept-late ${late.id} --reason`);

    const noReason = io(cwd);
    expect(await run(["accept-late", late.id, "--config", "audit.mjs"], noReason)).toBe(1);
    expect(noReason.stderr.join("")).toContain("--reason");

    const accepted = io(cwd);
    const args = ["accept-late", late.id, "--reason", "A long import", "--config", "audit.mjs"];
    expect(await run(args, accepted)).toBe(0);
    expect(accepted.stdout.join("")).toContain(`Accepted 1 event into checkpoint 1: ${late.id}`);

    const ok = io(cwd);
    expect(await run(["verify", "--config", "audit.mjs"], ok)).toBe(0);
    expect(ok.stdout.join("")).toContain("Verified 1 checkpoint and 4 events, 1 of them accepted late.");
  });

  it("needs --config and the checkpoints option", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    writeFileSync(join(cwd, "plain.mjs"), "export const audit = { log() {}, options: {} };\n");
    const t = io(cwd);
    expect(await run(["checkpoint"], t)).toBe(1);
    expect(await run(["verify", "--config", "plain.mjs"], t)).toBe(1);
    expect(t.stderr.join("")).toContain("Couldn't find your audit config");
    expect(t.stderr.join("")).toContain("needs checkpoints turned on");
  });
});

describe("opentrail prune and export", () => {
  const src = join(__dirname, "../../src");
  const config = `
import { opentrail } from ${JSON.stringify(join(src, "index.ts"))};
import { memoryAdapter } from ${JSON.stringify(join(src, "adapters/memory.ts"))};
// The CLI imports this file itself, as a separate module: it shares the test's database through globalThis.
export const database = ((globalThis.__cliShared ??= {})[decodeURIComponent(import.meta.url)] ??= memoryAdapter());
export const audit = opentrail({ database, retention: { keep: "365d", maxEvents: 2 } });
`;

  it("prunes until done and exports to a file or the terminal", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const file = join(cwd, "audit.mjs");
    writeFileSync(file, config);
    const { audit, database } = await import(file);
    const { oldEvents } = await import("../core/old-events");
    await database.insert(oldEvents(5, 400));
    await audit.log({ action: "invoice.created", organizationId: "org_1" });
    await audit.holds.place({ reason: "Case", target: { type: "invoice", id: "inv_0" } });

    const pruned = io(cwd);
    expect(await run(["prune", "--config", "audit.mjs", "--yes"], pruned)).toBe(0);
    expect(pruned.stdout.join("")).toMatch(/Removed 4 events from before .*\nKept 1 old event on legal hold\./);

    const csv = io(cwd);
    expect(await run(["export", "--config", "audit.mjs"], csv)).toBe(0);
    expect(csv.stdout.join("")).toBe("Wrote audit-export.csv.\n");
    const text = readFileSync(join(cwd, "audit-export.csv"), "utf8");
    expect(text.split("\r\n")[0]).toMatch(/^\ufeffid,occurred_at,action/);
    expect(await run(["export", "--config", "audit.mjs"], io(cwd))).toBe(1);

    const nd = io(cwd);
    expect(
      await run(["export", "--config", "audit.mjs", "--format", "ndjson", "--organization", "org_1", "-o", "-"], nd),
    ).toBe(0);
    const lines = nd.stdout
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.map((e) => e.organizationId)).toEqual(["org_1", "org_1"]);
  });

  it("explains bad input", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    writeFileSync(join(cwd, "plain.mjs"), "export const audit = { log() {}, options: {} };\n");
    const t = io(cwd);
    expect(await run(["prune", "--config", "plain.mjs"], t)).toBe(1);
    expect(await run(["export", "--config", "plain.mjs", "--format", "xml"], t)).toBe(1);
    expect(await run(["export", "--config", "plain.mjs", "--from", "soon"], t)).toBe(1);
    const err = t.stderr.join("");
    expect(err).toContain("needs retention turned on");
    expect(err).toContain("--format csv or --format ndjson");
    expect(err).toContain("--from must be an ISO date");
  });

  it("keeps the old file when an export fails, and refuses a folder", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const file = join(cwd, "audit.mjs");
    writeFileSync(file, config);
    const { audit, database } = await import(file);
    const { oldEvents } = await import("../core/old-events");
    await database.insert(oldEvents(1500, 400));
    await audit.log({ action: "invoice.created" });
    writeFileSync(join(cwd, "events.csv"), "the last good export");
    const { query } = database;
    let reads = 0;
    database.query = async (q: never) => {
      if (++reads > 1) throw new Error("connection lost");
      return query(q);
    };
    const failed = io(cwd);
    expect(await run(["export", "--config", "audit.mjs", "-o", "events.csv", "--force"], failed)).toBe(1);
    expect(failed.stderr.join("")).toContain("connection lost");
    expect(reads).toBe(2);
    expect(readFileSync(join(cwd, "events.csv"), "utf8")).toBe("the last good export");
    expect(readdirSync(cwd).sort()).toEqual(["audit.mjs", "events.csv"]);
    database.query = query;
    expect(await run(["export", "--config", "audit.mjs", "-o", "events.csv", "--force"], io(cwd))).toBe(0);
    expect(readFileSync(join(cwd, "events.csv"), "utf8")).toContain("invoice.created");
    expect(readdirSync(cwd).sort()).toEqual(["audit.mjs", "events.csv"]);

    mkdirSync(join(cwd, "exports"));
    for (const argv of [["export"], ["generate", "--adapter", "drizzle", "--provider", "pg"]]) {
      const folder = io(cwd);
      expect(await run([...argv, "--config", "audit.mjs", "-o", "exports", "--force"], folder), argv[0]).toBe(1);
      expect(folder.stderr.join(""), argv[0]).toContain("exports is a folder. Pass the name of a file.");
    }
  });

  it("ends quietly when the reader of its pipe leaves, as head does", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const events =
      'Array.from({ length: 3000 }, () => ({ action: "note.added", metadata: { note: "x".repeat(500) } }))';
    writeFileSync(join(cwd, "audit.mjs"), `${config}\nawait audit.logMany(${events});\n`);
    const jiti = join(__dirname, "../../node_modules/jiti/lib/jiti-cli.mjs");
    const argv = [jiti, join(src, "cli/index.ts"), "export", "--config", "audit.mjs", "-o", "-"];
    const child = spawn(process.execPath, argv, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (text) => {
      stderr += text;
    });
    child.stdout.once("data", () => child.stdout.destroy());
    const [code] = await once(child, "close");
    expect(stderr).toBe("");
    expect(code).toBe(0);
  });

  it("asks before pruning in a terminal", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const file = join(cwd, "audit.mjs");
    writeFileSync(file, config);
    const { database } = await import(file);
    const { oldEvents } = await import("../core/old-events");
    await database.insert(oldEvents(3, 400));
    const questions: string[] = [];
    const no = {
      ...io(cwd),
      confirm: async (q: string) => {
        questions.push(q);
        return false;
      },
    };
    expect(await run(["prune", "--config", "audit.mjs"], no)).toBe(1);
    expect(questions[0]).toContain("older than 365d");
    expect(database.events).toHaveLength(3);
    const yes = io(cwd);
    expect(await run(["prune", "--config", "audit.mjs", "--yes"], { ...yes, confirm: no.confirm })).toBe(0);
    expect(yes.stdout.join("")).toMatch(/^Removed 3 events/);
  });

  it("needs --yes to prune without a terminal, as in a cron job", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const file = join(cwd, "audit.mjs");
    writeFileSync(file, config);
    const { database } = await import(file);
    const { oldEvents } = await import("../core/old-events");
    await database.insert(oldEvents(3, 400));
    const t = io(cwd);
    expect(await run(["prune", "--config", "audit.mjs"], t)).toBe(1);
    expect(t.stderr.join("")).toContain("Pass --yes to prune without asking");
    expect(database.events).toHaveLength(3);
    const yes = io(cwd);
    expect(await run(["prune", "--config", "audit.mjs", "-y"], yes)).toBe(0);
    expect(yes.stdout.join("")).toMatch(/^Removed 3 events/);
  });

  it("shows what prune would remove with --dry-run, without asking or removing", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const file = join(cwd, "audit.mjs");
    writeFileSync(file, config);
    const { database, audit } = await import(file);
    const { oldEvents } = await import("../core/old-events");
    await database.insert(oldEvents(5, 400));
    await audit.holds.place({ reason: "Case", target: { type: "invoice", id: "inv_0" } });
    const asked: string[] = [];
    const t = {
      ...io(cwd),
      confirm: async (q: string) => {
        asked.push(q);
        return false;
      },
    };
    expect(await run(["prune", "--config", "audit.mjs", "--dry-run"], t)).toBe(0);
    expect(asked).toEqual([]);
    expect(t.stdout.join("")).toMatch(
      /^Dry run: would remove 2 events from before .*\. Nothing was removed\. That is one run's limit .*\nWould keep 1 old event on legal hold\./,
    );
    expect(database.events).toHaveLength(6);
  });

  it("says which sinks keep old events", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const file = join(cwd, "audit.mjs");
    writeFileSync(
      file,
      config.replace(
        'retention: { keep: "365d", maxEvents: 2 }',
        'retention: { keep: "365d" }, plugins: [{ id: "datadog", sink: { send() { throw new Error("down"); } } }], logger: { warn() {} }',
      ),
    );
    const { database, audit } = await import(file);
    const { oldEvents } = await import("../core/old-events");
    await database.insert(oldEvents(3, 400));
    await audit.deliver();
    const t = io(cwd);
    expect(await run(["prune", "--config", "audit.mjs", "--yes"], t)).toBe(0);
    expect(t.stdout.join("")).toMatch(/Removed 0 events .*\nKept 3 old events a sink hasn't sent yet \(datadog: 3\)\./);
  });

  it("writes the guard with retention from --config", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    writeFileSync(
      join(cwd, "audit.mjs"),
      `export const audit = { log() {}, options: { secret: "x", checkpoints: {}, retention: { keep: "30d" } } };\n`,
    );
    const t = io(cwd);
    expect(await run(["guard", "--provider", "pg", "--config", "audit.mjs", "-o", "-"], t)).toBe(0);
    const sql = t.stdout.join("");
    expect(sql).toContain("opentrail_append_only_keep('2592000000')");
    expect(sql).toContain('CREATE TRIGGER "audit_retention_append_only"');
  });
});

describe("opentrail generate --adapter kysely and migrate", () => {
  const src = join(__dirname, "../../src");

  it("writes SQL for each database", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const t = io(cwd);
    expect(await run(["generate", "--adapter", "kysely", "--provider", "mssql"], t)).toBe(0);
    const source = readFileSync(join(cwd, "audit-schema.sql"), "utf8");
    expect(source).toContain("CREATE TABLE [audit_event]");
    expect(source).toContain("datetime2(3)");
    expect(source).toContain("\nGO\n");
    expect(t.stdout.join("")).toContain("opentrail migrate");
    const pg = io(cwd);
    expect(await run(["generate", "--adapter", "kysely", "--provider", "pg", "-o", "-"], pg)).toBe(0);
    expect(pg.stdout.join("")).toContain("jsonb");
    const prisma = io(cwd);
    expect(await run(["generate", "--adapter", "prisma", "--provider", "mssql", "-o", "-"], prisma)).toBe(1);
    expect(prisma.stderr.join("")).toContain("Kysely adapter only");
  });

  it("creates the tables, then adds what a new plugin needs", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const file = join(cwd, "audit.mjs");
    const db = join(cwd, "app.db");
    const config = (plugins: string) => `
import Database from "better-sqlite3";
import { Kysely, SqliteDialect } from "kysely";
import { opentrail } from ${JSON.stringify(join(src, "index.ts"))};
import { kyselyAdapter } from ${JSON.stringify(join(src, "kysely/index.ts"))};
export const db = new Kysely({ dialect: new SqliteDialect({ database: new Database(${JSON.stringify(db)}) }) });
export const audit = opentrail({ database: kyselyAdapter(db), plugins: [${plugins}] });
`;
    writeFileSync(file, config(""));

    const asked: string[] = [];
    const no = {
      ...io(cwd),
      confirm: async (q: string) => {
        asked.push(q);
        return false;
      },
    };
    expect(await run(["migrate", "--config", "audit.mjs"], no)).toBe(1);
    expect(no.stdout.join("")).toContain('CREATE TABLE "audit_event"');
    expect(no.stdout.join("")).toContain("Nothing was changed.");
    expect(asked).toEqual(["Run it now?"]);

    const script = io(cwd);
    expect(await run(["migrate", "--config", "audit.mjs"], script)).toBe(1);
    expect(script.stderr.join("")).toContain("Pass --yes");

    const saved = io(cwd);
    expect(await run(["migrate", "--config", "audit.mjs", "-o", "migration.sql"], saved)).toBe(0);
    expect(readFileSync(join(cwd, "migration.sql"), "utf8")).toContain('CREATE TABLE "audit_event"');

    const yes = io(cwd);
    expect(await run(["migrate", "--config", "audit.mjs", "--yes"], yes)).toBe(0);
    expect(yes.stdout.join("")).toMatch(/Done: ran \d+ statements\./);
    const done = io(cwd);
    expect(await run(["migrate", "--config", "audit.mjs", "-y"], done)).toBe(0);
    expect(done.stdout.join("")).toContain("up to date");

    // A plugin with a new column: migrate adds it, and the table keeps its rows.
    writeFileSync(
      join(cwd, "audit2.mjs"),
      config(`{ id: "region", schema: { region: { type: "string", required: true, index: true } } }`),
    );
    const more = io(cwd);
    expect(await run(["migrate", "--config", "audit2.mjs", "--yes"], more)).toBe(0);
    expect(more.stdout.join("")).toContain('ALTER TABLE "audit_event" ADD COLUMN "region"');
    expect(more.stdout.join("")).toContain("Note:");
  });

  it("explains that other adapters use their own migrations", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    writeFileSync(
      join(cwd, "audit.mjs"),
      `import { opentrail } from ${JSON.stringify(join(src, "index.ts"))};
import { memoryAdapter } from ${JSON.stringify(join(src, "adapters/memory.ts"))};
export const audit = opentrail({ database: memoryAdapter() });
`,
    );
    const t = io(cwd);
    expect(await run(["migrate", "--config", "audit.mjs", "--yes"], t)).toBe(1);
    expect(t.stderr.join("")).toContain("migrate works with the Kysely adapter");
    const flags = io(cwd);
    expect(await run(["migrate", "--provider", "pg", "--config", "audit.mjs"], flags)).toBe(1);
    expect(flags.stderr.join("")).toContain("leave out --adapter");
  });
});

describe("opentrail health", () => {
  const src = join(__dirname, "../../src");
  const config = `
import { opentrail } from ${JSON.stringify(join(src, "index.ts"))};
import { memoryAdapter } from ${JSON.stringify(join(src, "adapters/memory.ts"))};
import { definePlugin } from ${JSON.stringify(join(src, "plugin.ts"))};
export const state = ((globalThis.__cliState ??= {})[decodeURIComponent(import.meta.url)] ??= { fail: false });
const sink = (id) => definePlugin({
  id,
  sink: {
    retry: { base: "1m" },
    async send() {
      if (id === "siem" && state.fail) throw new Error("connection refused");
    },
  },
});
// The CLI imports this file itself, as a separate module: it shares the test's database through globalThis.
export const database = ((globalThis.__cliShared ??= {})[decodeURIComponent(import.meta.url)] ??= memoryAdapter());
export const audit = opentrail({ database, plugins: [sink("webhook"), sink("siem")] });
`;

  it("prints each sink and exits with 1 when one is failing", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const file = join(cwd, "audit.mjs");
    writeFileSync(file, config);
    const { audit, state } = await import(file);
    await audit.log({ action: "invoice.created" });

    const fresh = io(cwd);
    expect(await run(["health", "--config", "audit.mjs"], fresh)).toBe(0);
    expect(fresh.stdout.join("")).toMatch(/^Sink {5}Status {2}Lag +Waiting\nwebhook +ok +\S+ +1 +not started yet\n/);

    await audit.deliver();
    state.fail = true;
    await audit.log({ action: "invoice.paid" });
    await audit.deliver();
    const failing = io(cwd);
    expect(await run(["health", "--config", "audit.mjs", "--behind-after", "5m"], failing)).toBe(1);
    const text = failing.stderr.join("");
    expect(text).toMatch(/webhook +ok +0ms +0/);
    expect(text).toMatch(/siem +failing +\S+ +1 +1 failed try: connection refused \(next try /);

    const json = io(cwd);
    expect(await run(["health", "--config", "audit.mjs", "--json"], json)).toBe(1);
    const parsed = JSON.parse(json.stdout.join(""));
    expect(parsed.ok).toBe(false);
    expect(parsed.sinks.map((s: { id: string; status: string }) => `${s.id}:${s.status}`)).toEqual([
      "webhook:ok",
      "siem:failing",
    ]);
  });

  it("needs the config, and says when there are no sinks", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    const t = io(cwd);
    expect(await run(["health"], t)).toBe(1);
    expect(t.stderr.join("")).toContain("Couldn't find your audit config");
    writeFileSync(
      join(cwd, "plain.mjs"),
      `import { opentrail } from ${JSON.stringify(join(src, "index.ts"))};
import { memoryAdapter } from ${JSON.stringify(join(src, "adapters/memory.ts"))};
export const audit = opentrail({ database: memoryAdapter() });
`,
    );
    const none = io(cwd);
    expect(await run(["health", "--config", "plain.mjs"], none)).toBe(0);
    expect(none.stdout.join("")).toBe("There are no sink plugins to deliver to.\n");
  });
});

describe("opentrail keygen", () => {
  it("prints an Ed25519 key pair that signs and verifies checkpoints", async () => {
    const t = io(tmpdir());
    expect(await run(["keygen"], t)).toBe(0);
    const out = t.stdout.join("");
    const privateKey = /^OPENTRAIL_CHECKPOINT_PRIVATE_KEY=(\S+)$/m.exec(out)?.[1];
    const publicKey = /^OPENTRAIL_CHECKPOINT_PUBLIC_KEY=(\S+)$/m.exec(out)?.[1];
    expect(privateKey).toBeDefined();
    expect(publicKey).toBeDefined();
    expect(t.stderr.join("")).toContain("public key");
    const database = memoryAdapter();
    const app = opentrail({ database, checkpoints: { privateKey, delay: 0 } });
    await app.log({ action: "invoice.paid" });
    await new Promise((r) => setTimeout(r, 5));
    await app.checkpoint();
    expect(await opentrail({ database, checkpoints: { publicKey } }).verify()).toMatchObject({ ok: true, events: 1 });
  });
});

describe("opentrail secret", () => {
  it("prints a new secret, as an environment variable, that opentrail() takes", async () => {
    const t = io(tmpdir());
    expect(await run(["secret"], t)).toBe(0);
    const secret = /^OPENTRAIL_SECRET=(\S+)$/m.exec(t.stdout.join(""))?.[1];
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(t.stderr.join("")).toContain("keep it out of the database");
    const again = io(tmpdir());
    await run(["secret"], again);
    expect(again.stdout.join("")).not.toContain(secret);
    const app = opentrail({ database: memoryAdapter(), secret, checkpoints: { delay: 0 } });
    await app.log({ action: "invoice.paid" });
    await new Promise((r) => setTimeout(r, 5));
    await app.checkpoint();
    expect(await app.verify()).toMatchObject({ ok: true, events: 1 });
  });
});

describe("opentrail erase", () => {
  const src = join(__dirname, "../../src");
  const config = `
import { opentrail } from ${JSON.stringify(join(src, "index.ts"))};
import { memoryAdapter } from ${JSON.stringify(join(src, "adapters/memory.ts"))};
// The CLI imports this file itself, as a separate module: it shares the test's database through globalThis.
export const database = ((globalThis.__cliShared ??= {})[decodeURIComponent(import.meta.url)] ??= memoryAdapter());
export const audit = opentrail({ database, secret: "a-personal-data-secret-of-32-chars!", personalData: { cacheTtl: 0 } });
`;

  it("asks, erases and says so", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    writeFileSync(join(cwd, "audit.mjs"), config);
    const { audit } = await import(join(cwd, "audit.mjs"));
    await audit.log({ action: "user.updated", actor: { type: "user", id: "user_1", name: "Ada" } });

    const missing = io(cwd);
    expect(await run(["erase", "--config", "audit.mjs"], missing)).toBe(1);
    expect(missing.stderr.join("")).toContain("Pass the id of one person");
    const noTty = io(cwd);
    expect(await run(["erase", "user_1", "--config", "audit.mjs"], noTty)).toBe(1);
    expect(noTty.stderr.join("")).toContain("--yes");
    const declined = { ...io(cwd), confirm: async () => false };
    expect(await run(["erase", "user_1", "--config", "audit.mjs"], declined)).toBe(1);
    expect((await audit.query()).events[0].actor.name).toBe("Ada");

    const done = io(cwd);
    expect(await run(["erase", "user_1", "--config", "audit.mjs", "--yes", "--reason", "Request 7"], done)).toBe(0);
    expect(done.stdout.join("")).toContain("Erased user_1.");
    const events = (await audit.query()).events;
    expect(events[0]).toMatchObject({ action: "personal_data.erased", metadata: { reason: "Request 7" } });
    expect(events[1].erased).toEqual(["actor"]);
    const again = io(cwd);
    expect(await run(["erase", "user_1", "--config", "audit.mjs", "-y"], again)).toBe(0);
    expect(again.stdout.join("")).toContain("was already erased");
  });

  it("refuses an option the command doesn't have, before it does anything", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    writeFileSync(join(cwd, "audit.mjs"), config);
    const { audit } = await import(join(cwd, "audit.mjs"));
    await audit.log({ action: "user.updated", actor: { type: "user", id: "user_1", name: "Ada" } });
    // It would erase for good, though a rehearsal was asked for.
    const t = io(cwd);
    expect(await run(["erase", "user_1", "--config", "audit.mjs", "--dry-run", "--yes"], t)).toBe(1);
    expect(t.stderr.join("")).toContain("opentrail erase has no --dry-run option.");
    expect(t.stderr.join("")).toContain("--config, --yes, --reason, --ignore-holds");
    expect((await audit.query()).events[0].actor.name).toBe("Ada");
    const cases: [argv: string[], message: string][] = [
      [["verify", "--from", "2026-01-01"], "opentrail verify has no --from option."],
      [["migrate", "--table", "events"], "opentrail migrate has no --table option."],
      [["secret", "--json"], "opentrail secret has no --json option. It takes none."],
      [["prune", "org_1", "--yes"], 'opentrail prune doesn\'t take "org_1".'],
    ];
    for (const [argv, message] of cases) {
      const other = io(cwd);
      expect(await run(argv, other), argv.join(" ")).toBe(1);
      expect(other.stderr.join(""), argv.join(" ")).toContain(message);
    }
  });

  it("needs the personalData option", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    writeFileSync(join(cwd, "plain.mjs"), "export const audit = { log() {}, options: {} };\n");
    const t = io(cwd);
    expect(await run(["erase", "user_1", "--config", "plain.mjs", "-y"], t)).toBe(1);
    expect(t.stderr.join("")).toContain("needs personalData turned on");
    const r = io(cwd);
    expect(await run(["rewrap-keys", "--config", "plain.mjs"], r)).toBe(1);
    expect(r.stderr.join("")).toContain("needs personalData turned on");
  });
});

describe("opentrail rewrap-keys", () => {
  const src = join(__dirname, "../../src");
  const config = (secret: string) => `
import { opentrail } from ${JSON.stringify(join(src, "index.ts"))};
import { memoryAdapter } from ${JSON.stringify(join(src, "adapters/memory.ts"))};
export const database = globalThis.__rewrapDatabase ??= memoryAdapter();
export const audit = opentrail({ database, secret: ${secret}, personalData: {} });
`;

  it("rewraps every key with the first secret and says how many", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opentrail-cli-"));
    writeFileSync(join(cwd, "old.mjs"), config(JSON.stringify("a-personal-data-secret-of-32-chars!")));
    writeFileSync(
      join(cwd, "rotating.mjs"),
      config(JSON.stringify(["a-brand-new-secret-of-at-least-32-chars", "a-personal-data-secret-of-32-chars!"])),
    );
    const { audit } = await import(join(cwd, "old.mjs"));
    await audit.log({ action: "user.updated", actor: { type: "user", id: "user_1", name: "Ada" } });

    const t = io(cwd);
    expect(await run(["rewrap-keys", "--config", "rotating.mjs"], t)).toBe(0);
    expect(t.stdout.join("")).toContain("Rewrapped 1 of 1 keys.");
    const again = io(cwd);
    expect(await run(["rewrap-keys", "--config", "rotating.mjs"], again)).toBe(0);
    expect(again.stdout.join("")).toContain("Rewrapped 0 of 1 keys.");
  });
});
