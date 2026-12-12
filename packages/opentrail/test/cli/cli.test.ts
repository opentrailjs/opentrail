import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../../src/cli/run";

function io(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  return { cwd, out: (t: string) => out.push(t), err: (t: string) => err.push(t), stdout: out, stderr: err };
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
    const named = io(cwd);
    expect(
      await run(["generate", "--adapter", "prisma", "--provider", "mysql", "--model", "Audit", "-o", "-"], named),
    ).toBe(0);
    expect(named.stdout.join("")).toContain("model Audit {");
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
});
