import { describe, expect, it } from "vitest";
import { generatePrismaModel, modelNameFor } from "../../src/prisma/generate";
import {
  backField,
  readEnumValues,
  readKeyFields,
  readModelKeys,
  readRelationFields,
  readRelations,
} from "../../src/prisma/schema";

// The generated model is also the one the adapter tests run against: test/setup/prepare.ts
// puts it in each test schema and creates the tables from it with `prisma migrate diff`.
describe("generatePrismaModel", () => {
  it("names the model after the table", () => {
    expect(modelNameFor("audit_event")).toBe("AuditEvent");
    expect(modelNameFor("team_audit_log")).toBe("TeamAuditLog");
    const source = generatePrismaModel({ provider: "pg", tableName: "audit_log" });
    expect(source).toContain("model AuditLog {");
    expect(source).toContain('@@map("audit_log")');
    expect(source).toContain('@@index([organizationId, occurredAt(sort: Desc)], map: "audit_log_organization_idx")');
  });

  it("adds the trace index and a unique idempotency key", () => {
    const source = generatePrismaModel({ provider: "pg" });
    expect(source).toContain('traceId        String?  @map("trace_id")');
    expect(source).toContain('@@index([traceId, occurredAt(sort: Desc)], map: "audit_event_trace_idx")');
    expect(source).toContain('@@index([onBehalfOf, occurredAt(sort: Desc)], map: "audit_event_on_behalf_idx")');
    expect(source).toContain('@@unique([idempotencyKey], map: "audit_event_idempotency_key_idx")');
    expect(generatePrismaModel({ provider: "mysql" })).toMatch(
      /idempotencyKey\s+String\?\s+@map\("idempotency_key"\) @db\.VarChar\(255\)/,
    );
  });

  it("uses each database's column types", () => {
    expect(generatePrismaModel({ provider: "pg" })).toContain("@db.Timestamptz(3)");
    expect(generatePrismaModel({ provider: "mysql" })).toContain("@db.VarChar(36)");
    expect(generatePrismaModel({ provider: "sqlite" })).not.toContain("@db.");
  });

  it("refuses unsafe names", () => {
    expect(() => generatePrismaModel({ provider: "pg", tableName: "a-b" })).toThrow(/table name/);
    expect(() => generatePrismaModel({ provider: "pg", modelName: "1x" })).toThrow(/model name/);
    // @ts-expect-error an unknown provider
    expect(() => generatePrismaModel({ provider: "oracle" })).toThrow(/provider/);
  });
});

describe("readModelKeys", () => {
  const schema = `
// model Fake { id String @id }
model Invoice {
  id     String @id @default(cuid()) // the key
  number String @unique
  @@map("invoices")
}
model LineItem {
  invoiceId String
  lineNo    Int
  @@id(fields: [invoiceId, lineNo])
}
model Customer {
  email String @unique
  name  String @default("a // b")
}
model Pair {
  a Int
  b Int
  @@unique([a, b])
}
model Loose {
  a Int
}
`;

  it("finds the primary key, then unique fields", () => {
    expect(readModelKeys(schema, "Invoice")).toEqual({ id: ["id"], table: "invoices" });
    expect(readModelKeys(schema, "LineItem")).toEqual({ id: ["invoiceId", "lineNo"], table: "LineItem" });
    expect(readModelKeys(schema, "Customer")).toEqual({ id: ["email"], table: "Customer" });
    expect(readModelKeys(schema, "Pair")).toEqual({ id: ["a", "b"], table: "Pair" });
    expect(readModelKeys(schema, "Loose")).toEqual({ id: [], table: "Loose" });
  });

  it("reads a key's fields wherever they are among its arguments", () => {
    const model = (attribute: string) =>
      `model Seat {\n  code String @unique\n  row String\n  no Int\n  ${attribute}\n}`;
    for (const attribute of [
      '@@id(name: "place", fields: [row, no])',
      '@@id(map: "pk[seat](row)", fields: [row, no])',
      '@@id([row, no], name: "place")',
      "@@id([row(length: 100, sort: Desc), no(sort: Desc)])",
    ]) {
      expect(readModelKeys(model(attribute), "Seat"), attribute).toEqual({ id: ["row", "no"], table: "Seat" });
      expect([...readKeyFields(model(attribute), "Seat")], attribute).toEqual(["code", "row", "no"]);
    }
  });

  it("finds the database's names for enum values", () => {
    const enums = readEnumValues(`
enum Plan {
  FREE // the default
  PRO  @map("pro-2024") /// was "pro"
  @@map("plans")
}
enum Side { LEFT }
model Account { id String @id }`);
    expect(Object.fromEntries(enums.get("Plan") ?? [])).toEqual({ FREE: "FREE", PRO: "pro-2024" });
    expect([...enums.keys()]).toEqual(["Plan", "Side"]);
  });

  it("finds every field that is in a key", () => {
    expect([...readKeyFields(schema, "Invoice")]).toEqual(["id", "number"]);
    expect([...readKeyFields(schema, "LineItem")]).toEqual(["invoiceId", "lineNo"]);
    expect([...readKeyFields(schema, "Pair")]).toEqual(["a", "b"]);
    expect([...readKeyFields(schema, "Loose")]).toEqual([]);
    const named =
      'model Seat {\n  id Int @id\n  row Int\n  no Int\n  @@unique(name: "place", fields: [row, no(sort: Desc)])\n}';
    expect([...readKeyFields(named, "Seat")]).toEqual(["id", "row", "no"]);
  });

  it("ignores models in comments and missing models", () => {
    expect(readModelKeys(schema, "Fake")).toBeUndefined();
  });
});

describe("readRelations", () => {
  const schema = `
// model Fake { x Team @relation(fields: [y], references: [id], onDelete: Cascade) }
model Team {
  id      String   @id
  code    String   @unique
  members Member[]
}
model Member {
  id     String @id
  teamId String
  team   Team   @relation(fields: [teamId], references: [id], onDelete: Cascade) // its team
}
model Badge {
  id       String  @id
  memberId String?
  member   Member? @relation("held", fields: [memberId], references: [id])
}
model Label {
  a    String
  b    String
  team Team   @relation(fields: [a, b], references: [code, id], onDelete: NoAction, onUpdate: Restrict)
}
`;

  it("reads each foreign key, with Prisma's defaults for the actions left out", () => {
    expect(readRelations(schema)).toEqual([
      { model: "Member", fields: ["teamId"], references: "Team", to: ["id"], onDelete: "cascade", onUpdate: "cascade" },
      {
        model: "Badge",
        fields: ["memberId"],
        references: "Member",
        to: ["id"],
        onDelete: "set null",
        onUpdate: "cascade",
      },
      {
        model: "Label",
        fields: ["a", "b"],
        references: "Team",
        to: ["code", "id"],
        onDelete: "none",
        onUpdate: "none",
      },
    ]);
  });

  it("reads the relation fields of each model, and the field on the other side", () => {
    const schema = `
model Team {
  id      String   @id
  members Member[]
  // lead  Member  (a comment, not a field)
  leadId  String?
  lead    Member?  @relation("Lead", fields: [leadId], references: [id])
}
model Member {
  id     String @id
  teamId String
  team   Team   @relation(fields: [teamId], references: [id])
  leads  Team[] @relation(name: "Lead")
  boss   Member? @relation("Boss", fields: [bossId], references: [id])
  bossId String?
  staff  Member[] @relation("Boss")
}`;
    const fields = readRelationFields(schema);
    expect(Object.fromEntries(fields.get("Team") ?? [])).toEqual({
      members: { model: "Member", list: true, name: undefined },
      lead: { model: "Member", list: false, name: "Lead" },
    });
    expect(backField(fields, "Team", "members")).toEqual({ name: "team", list: false });
    expect(backField(fields, "Member", "team")).toEqual({ name: "members", list: true });
    expect(backField(fields, "Team", "lead")).toEqual({ name: "leads", list: true });
    // A relation from a model to itself.
    expect(backField(fields, "Member", "boss")).toEqual({ name: "staff", list: true });
    expect(backField(fields, "Member", "staff")).toEqual({ name: "boss", list: false });
  });
});
