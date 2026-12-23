// Generates a Prisma client and the table DDL for each test database, from the
// app models below plus the Opentrail models that `opentrail generate` writes.
// Runs before the tests and the type check; skips work when nothing changed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type GenerateProvider, generatePrismaModel } from "../../../src/prisma/generate.ts";
import {
  ADAPTER_TEST_SCHEMA,
  KEPT_SCHEMA,
  OUTBOX_SCHEMA,
  PROOF_SCHEMA,
  RENAMED_FIELDS,
  RENAMED_SCHEMA,
} from "./prepare-schema.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "generated");
const require = createRequire(import.meta.url);
const prismaCli = require.resolve("prisma/build/index.js");
const prismaVersion = (require("prisma/package.json") as { version: string }).version;

const DATASOURCE: Record<GenerateProvider, { provider: string; url: string }> = {
  pg: { provider: "postgresql", url: "postgresql://user@localhost:5432/opentrail" },
  mysql: { provider: "mysql", url: "mysql://user@localhost:3306/opentrail" },
  sqlite: { provider: "sqlite", url: "file:./unused.db" },
};

function appModels(provider: GenerateProvider): string {
  const money = provider === "sqlite" ? "Decimal?" : "Decimal? @db.Decimal(10, 2)";
  // A key the database stores in another form than the one given: Postgres writes a uuid in
  // lower case, MySQL drops a CHAR's trailing spaces. SQLite keeps text as it is.
  const tokenId =
    provider === "pg" ? "String @id @db.Uuid" : provider === "mysql" ? "String @id @db.Char(8)" : "String @id";
  return `
model Invoice {
  id        String   @id @default(cuid())
  number    String
  customer  String
  amount    Int
  status    String   @default("draft")
  notes     Json?
  price     ${money}
  apiToken  String?  @map("api_token")
  updatedAt DateTime @updatedAt @map("updated_at")

  @@map("invoices")
}

model Product {
  id    Int    @id @default(autoincrement())
  name  String
  price Int

  @@map("products")
}

/// A composite primary key.
model LineItem {
  invoiceId String @map("invoice_id")
  lineNo    Int    @map("line_no")
  qty       Int

  @@id([invoiceId, lineNo])
  @@map("line_items")
}

/// No @id: rows are told apart by the unique email.
model Customer {
  email String @unique
  name  String

  @@map("customers")
}

/// Named as prisma db pull names a table: in lower case, without @@map.
model ledger_entries {
  id     String @id
  amount Int
}

model Note {
  id   Int    @id @default(autoincrement())
  body String

  @@map("notes")
}

model Token {
  id    ${tokenId}
  label String

  @@map("tokens")
}

/// Values the database stores under other names than the client's, one of them in the key.
enum TicketKind {
  BUG     @map("bug")
  FEATURE @map("feature-request")
}

model Ticket {
  board String
  kind  TicketKind
  title String
  state TicketKind @default(BUG)

  @@id([board, kind])
  @@map("tickets")
}

/// Models tied by foreign keys, for the cascade tests.
model Team {
  id       String    @id
  code     String    @unique
  name     String
  members  Member[]
  projects Project[]
  labels   Label[]
  board    Board?
  desk     Desk?

  @@map("teams")
}

model Member {
  id     String  @id
  teamId String  @map("team_id")
  name   String
  team   Team    @relation(fields: [teamId], references: [id], onDelete: Cascade)
  badges Badge[]

  @@map("members")
}

model Project {
  id     String @id
  teamId String @map("team_id")
  team   Team   @relation(fields: [teamId], references: [id], onDelete: Cascade)
  tasks  Task[]

  @@map("projects")
}

model Task {
  id        String  @id
  projectId String  @map("project_id")
  title     String
  project   Project @relation(fields: [projectId], references: [id], onDelete: Cascade)

  @@map("tasks")
}

/// No onDelete: an optional relation sets its key to null.
model Badge {
  id       String  @id
  memberId String? @map("member_id")
  label    String
  member   Member? @relation(fields: [memberId], references: [id])

  @@map("badges")
}

/// No onUpdate: a new team code is copied here.
model Label {
  id       String @id
  teamCode String @map("team_code")
  team     Team   @relation(fields: [teamCode], references: [code], onDelete: Cascade)

  @@map("labels")
}

/// A team's board follows its code, and the board's cards follow the board.
model Board {
  id       String @id
  teamCode String @unique @map("team_code")
  team     Team   @relation(fields: [teamCode], references: [code], onDelete: Cascade, onUpdate: Cascade)
  cards    Card[]

  @@map("boards")
}

model Card {
  id        String @id
  boardCode String @map("board_code")
  board     Board  @relation(fields: [boardCode], references: [teamCode], onDelete: Cascade, onUpdate: Cascade)

  @@map("cards")
}

/// A team's desk follows its code, and loses it when the team is deleted; the desk's chairs follow the desk.
model Desk {
  id       String  @id
  teamCode String? @unique @map("team_code")
  team     Team?   @relation(fields: [teamCode], references: [code], onDelete: SetNull, onUpdate: Cascade)
  chairs   Chair[]

  @@map("desks")
}

model Chair {
  id       String  @id
  deskCode String? @map("desk_code")
  desk     Desk?   @relation(fields: [deskCode], references: [teamCode], onUpdate: Cascade)

  @@map("chairs")
}
`;
}

function schemaFor(provider: GenerateProvider): string {
  return `// Generated by test/setup/prepare.ts.
generator client {
  provider     = "prisma-client"
  output       = "./client"
  moduleFormat = "esm"
}

datasource db {
  provider = "${DATASOURCE[provider].provider}"
}
${appModels(provider)}
${generatePrismaModel({ provider })}
${generatePrismaModel({ provider, tableName: "team_audit" })}
${generatePrismaModel({ provider, tableName: "outbox_event", schema: OUTBOX_SCHEMA })}
${generatePrismaModel({ provider, tableName: "proof_event", schema: PROOF_SCHEMA })}
${generatePrismaModel({ provider, tableName: "kept_event", schema: KEPT_SCHEMA })}
${generatePrismaModel({ provider, tableName: "pr_event", schema: RENAMED_SCHEMA, fields: RENAMED_FIELDS })}
${generatePrismaModel({ provider, tableName: "at_event", schema: ADAPTER_TEST_SCHEMA })}`;
}

function prisma(dir: string, args: string[]): string {
  return execFileSync(process.execPath, [prismaCli, ...args, "--config", join(dir, "prisma.config.mjs")], {
    cwd: dir,
    encoding: "utf8",
    // Quiet on success; a failure throws with Prisma's own message.
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: "1", CHECKPOINT_DISABLE: "1" },
  });
}

for (const provider of ["sqlite", "pg", "mysql"] as const) {
  const dir = join(root, provider);
  const schema = schemaFor(provider);
  const stamp = createHash("sha256").update(`${prismaVersion}\n${schema}`).digest("hex");
  const stampFile = join(dir, ".stamp");
  if (existsSync(stampFile) && readFileSync(stampFile, "utf8") === stamp) continue;

  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "schema.prisma"), schema);
  writeFileSync(
    join(dir, "prisma.config.mjs"),
    `export default { schema: "./schema.prisma", datasource: { url: ${JSON.stringify(DATASOURCE[provider].url)} } };\n`,
  );
  prisma(dir, ["generate", "--schema", "./schema.prisma"]);
  const sql = prisma(dir, ["migrate", "diff", "--from-empty", "--to-schema", "./schema.prisma", "--script"]);
  writeFileSync(join(dir, "schema.sql"), sql);
  writeFileSync(stampFile, stamp);
  console.log(`[prepare] Prisma ${prismaVersion} client and DDL for ${provider}`);
}
