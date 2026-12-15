// Writes schema.prisma for each database, with the app's Invoice model and the
// AuditEvent model that `opentrail generate --adapter prisma` writes, then runs
// `prisma generate` and saves the SQL that `prisma migrate` would run.
// An app does this once with `prisma migrate dev`.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type GenerateProvider, generatePrismaModel, prismaMysqlKeyCollation } from "opentrail/prisma";

const here = dirname(fileURLToPath(import.meta.url));
const prismaCli = createRequire(import.meta.url).resolve("prisma/build/index.js");

const DATASOURCE: Record<GenerateProvider, { provider: string; url: string }> = {
  pg: { provider: "postgresql", url: "postgresql://user@localhost:5432/opentrail" },
  mysql: { provider: "mysql", url: "mysql://user@localhost:3306/opentrail" },
  sqlite: { provider: "sqlite", url: "file:./unused.db" },
};

for (const provider of ["sqlite", "pg", "mysql"] as const) {
  const dir = join(here, "generated", provider);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "schema.prisma"),
    `generator client {
  provider     = "prisma-client"
  output       = "./client"
  moduleFormat = "esm"
}

datasource db {
  provider = "${DATASOURCE[provider].provider}"
}

model Invoice {
  id        String   @id
  number    String
  customer  String
  amount    Int
  status    String   @default("draft")
  updatedAt DateTime @updatedAt @map("updated_at")

  @@map("invoices")
}

${generatePrismaModel({ provider })}`,
  );
  // The URL is never used: `migrate diff` only needs to know the kind of database.
  writeFileSync(
    join(dir, "prisma.config.mjs"),
    `export default { schema: "./schema.prisma", datasource: { url: ${JSON.stringify(DATASOURCE[provider].url)} } };\n`,
  );
  const prisma = (args: string[]) =>
    execFileSync(process.execPath, [prismaCli, ...args, "--config", join(dir, "prisma.config.mjs")], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: "1", CHECKPOINT_DISABLE: "1" },
    });
  prisma(["generate", "--schema", "./schema.prisma"]);
  const sql = prisma(["migrate", "diff", "--from-empty", "--to-schema", "./schema.prisma", "--script"]);
  // On MySQL, what the Prisma docs tell apps to add to their migration: keys that compare with case.
  writeFileSync(join(dir, "schema.sql"), provider === "mysql" ? `${sql}\n${prismaMysqlKeyCollation()}\n` : sql);
}
