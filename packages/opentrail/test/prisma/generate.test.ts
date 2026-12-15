import { describe, expect, it } from "vitest";
import { generatePrismaModel, modelNameFor } from "../../src/prisma/generate";
import { readModelKeys, readRelations } from "../../src/prisma/schema";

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
});
