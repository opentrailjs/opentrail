import { eq, inArray, sql } from "drizzle-orm";
import * as pg from "drizzle-orm/pg-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { drizzleAdapter, withAudit } from "../../src/drizzle/index";
import { auditTable } from "../../src/drizzle/schema";
import { type AuditEvent, defineActions, opentrail } from "../../src/index";
import { accountsWithoutUnique, appSchema } from "./setup/app-schema";
import { openDatabase, type TestDatabase, testDatabases } from "./setup/databases";

// biome-ignore lint/suspicious/noExplicitAny: the tests run the same code against every Drizzle dialect.
type Any = any;

for (const target of testDatabases) {
  describe(`withAudit on ${target.name}`, () => {
    const provider = target.provider;
    const schema = appSchema(provider);
    const events = auditTable(provider);
    let tdb: TestDatabase;
    let raw: Any;
    const warn = vi.fn();

    const makeAudit = (options: Record<string, unknown> = {}) =>
      opentrail({ database: drizzleAdapter(raw), logger: { warn }, ...options });
    let audit: ReturnType<typeof makeAudit>;
    let db: Any;

    const all = async (): Promise<AuditEvent[]> => (await audit.query({ limit: 100 })).events.reverse();

    beforeAll(async () => {
      tdb = await openDatabase(target);
      raw = tdb.db;
      await tdb.createTables({ ...schema, events });
    });
    afterAll(() => tdb.close());

    beforeEach(async () => {
      await tdb.truncate([events, ...Object.values(schema)]);
      warn.mockClear();
      audit = makeAudit();
      db = withAudit(raw, audit, {
        tables: {
          invoices: { ignore: ["updatedAt"], name: (row) => row.number as string },
          products: true,
          line_items: true,
          accounts: true,
        },
      });
    });

    const newInvoice = (over: Record<string, unknown> = {}) => ({
      number: "INV-001",
      customer: "Abebe",
      amount: 100,
      ...over,
    });

    it("records a created row with its values, id and name", async () => {
      await db.insert(schema.invoices).values(newInvoice({ notes: { lines: [1, 2] } }));
      const [row] = await raw.select().from(schema.invoices);
      const [event] = await all();
      expect(event?.action).toBe("invoice.created");
      expect(event?.actor).toEqual({ type: "system", id: "system" });
      expect(event?.target).toEqual({ type: "invoice", id: row.id, name: "INV-001" });
      expect(event?.changes).toEqual({
        id: { before: null, after: row.id },
        number: { before: null, after: "INV-001" },
        customer: { before: null, after: "Abebe" },
        amount: { before: null, after: 100 },
        status: { before: null, after: "draft" },
        notes: { before: null, after: { lines: [1, 2] } },
      });
    });

    it("records an update with only the fields that changed", async () => {
      await raw.insert(schema.invoices).values({ id: "inv_a", ...newInvoice() });
      await db
        .update(schema.invoices)
        .set({ amount: 120, status: "sent", updatedAt: new Date(Date.now() + 5000) })
        .where(eq(schema.invoices.id, "inv_a"));
      const [event] = await all();
      expect(event?.action).toBe("invoice.updated");
      expect(event?.target).toEqual({ type: "invoice", id: "inv_a", name: "INV-001" });
      expect(event?.changes).toEqual({
        amount: { before: 100, after: 120 },
        status: { before: "draft", after: "sent" },
      });
    });

    it("records nothing when an update changes nothing, or only ignored fields", async () => {
      await raw.insert(schema.invoices).values({ id: "inv_a", ...newInvoice() });
      await db.update(schema.invoices).set({ amount: 100 }).where(eq(schema.invoices.id, "inv_a"));
      await db
        .update(schema.invoices)
        .set({ updatedAt: new Date(Date.now() + 5000) })
        .where(eq(schema.invoices.id, "inv_a"));
      await db.update(schema.invoices).set({ amount: 5 }).where(eq(schema.invoices.id, "missing"));
      expect(await all()).toEqual([]);
    });

    it("records a delete with the values the row had", async () => {
      await raw.insert(schema.invoices).values({ id: "inv_a", ...newInvoice() });
      await db.delete(schema.invoices).where(eq(schema.invoices.id, "inv_a"));
      const [event] = await all();
      expect(event?.action).toBe("invoice.deleted");
      expect(event?.changes?.amount).toEqual({ before: 100, after: null });
      expect(event?.changes?.updatedAt).toBeUndefined();
      expect(await raw.select().from(schema.invoices)).toEqual([]);
    });

    it("records a created row whose key the database stores in another form", async () => {
      // An integer key given as text: every database stores "007" as 7.
      await db.insert(schema.products).values({ id: "007" as never, name: "Pen", price: 5 });
      await db.insert(schema.products).values([
        { id: "010" as never, name: "Ink", price: 3 },
        { id: 11, name: "Pad", price: 2 },
      ]);
      expect((await all()).map((e) => [e.action, e.target?.id])).toEqual([
        ["product.created", "7"],
        ["product.created", "10"],
        ["product.created", "11"],
      ]);
      expect(warn).not.toHaveBeenCalled();
    });

    it.runIf(provider === "pg")("records a row whose uuid Postgres stores in lower case", async () => {
      const tokens = pg.pgTable("tokens", { id: pg.uuid("id").primaryKey(), label: pg.text("label").notNull() });
      await tdb.createTables({ tokens });
      const tokenDb = withAudit(raw, audit, { tables: { tokens: true } });
      const id = crypto.randomUUID().toUpperCase();
      await tokenDb.insert(tokens).values({ id, label: "deploy key" });
      const [event] = await all();
      expect(event?.action).toBe("token.created");
      expect(event?.target?.id).toBe(id.toLowerCase());
      expect(event?.changes?.label).toEqual({ before: null, after: "deploy key" });
    });

    it.runIf(provider === "pg")("records a summary, with a warning, for a row it can't read back", async () => {
      const codes = pg.pgTable("codes", { id: pg.text("id").primaryKey(), label: pg.text("label").notNull() });
      await tdb.createTables({ codes });
      // A trigger that makes its own id: the row is stored, but not under the key the app gave.
      await tdb.exec(
        "CREATE OR REPLACE FUNCTION codes_prefix() RETURNS trigger AS $$ BEGIN NEW.id := 'c_' || NEW.id; RETURN NEW; END $$ LANGUAGE plpgsql",
      );
      await tdb.exec("CREATE TRIGGER codes_prefix BEFORE INSERT ON codes FOR EACH ROW EXECUTE FUNCTION codes_prefix()");
      const codeDb = withAudit(raw, audit, { tables: { codes: true } });
      await codeDb.insert(codes).values({ id: "a1", label: "launch" });
      const [event] = await all();
      expect(event?.action).toBe("code.created");
      expect(event?.metadata).toMatchObject({ summary: true, rows: 1, reason: "inserted rows not read back" });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("couldn't be read back"));
    });

    it("records one event per row for a bulk update", async () => {
      await raw.insert(schema.invoices).values([
        { id: "inv_a", ...newInvoice() },
        { id: "inv_b", ...newInvoice({ number: "INV-002" }) },
        { id: "inv_c", ...newInvoice({ number: "INV-003", customer: "Sara" }) },
      ]);
      await db.update(schema.invoices).set({ status: "void" }).where(eq(schema.invoices.customer, "Abebe"));
      const found = await all();
      expect(found.map((e) => e.target?.id).sort()).toEqual(["inv_a", "inv_b"]);
      expect(found.every((e) => e.action === "invoice.updated")).toBe(true);
    });

    it("records one summary event above maxRows", async () => {
      db = withAudit(raw, audit, { tables: { invoices: true }, maxRows: 2 });
      await raw.insert(schema.invoices).values([
        { id: "inv_a", ...newInvoice() },
        { id: "inv_b", ...newInvoice() },
        { id: "inv_c", ...newInvoice() },
      ]);
      await db.update(schema.invoices).set({ status: "void" }).where(eq(schema.invoices.customer, "Abebe"));
      const [event, ...rest] = await all();
      expect(rest).toEqual([]);
      expect(event?.action).toBe("invoice.updated");
      expect(event?.target).toBeUndefined();
      expect(event?.changes).toBeUndefined();
      expect(event?.metadata).toMatchObject({ summary: true, table: "invoices", rows: 3 });
      expect(String(event?.metadata?.filter)).toContain("customer");
      expect(String(event?.metadata?.filter)).not.toContain("Abebe");
    });

    it("redacts secret fields", async () => {
      await db.insert(schema.invoices).values(newInvoice({ apiToken: "tok_live_123" }));
      const [event] = await all();
      expect(event?.changes?.apiToken).toEqual({ before: "[REDACTED]", after: "[REDACTED]" });
    });

    it("takes the actor and organization from the request context", async () => {
      await audit.withContext(
        { actor: { type: "user", id: "user_1", name: "Abebe" }, organizationId: "org_1" },
        async () => {
          await db.insert(schema.invoices).values(newInvoice());
        },
      );
      const [event] = await all();
      expect(event?.actor).toEqual({ type: "user", id: "user_1", name: "Abebe" });
      expect(event?.organizationId).toBe("org_1");
    });

    it("leaves tables that are not listed alone", async () => {
      await db.insert(schema.notes).values({ body: "hello" });
      await db.update(schema.notes).set({ body: "bye" });
      await db.delete(schema.notes);
      expect(await all()).toEqual([]);
    });

    it("records rows of a table with a composite primary key", async () => {
      await db.insert(schema.lineItems).values([
        { invoiceId: "inv_a", lineNo: 1, qty: 1 },
        { invoiceId: "inv_a", lineNo: 2, qty: 1 },
      ]);
      await db.update(schema.lineItems).set({ qty: 3 }).where(eq(schema.lineItems.lineNo, 2));
      const found = await all();
      expect(found.map((e) => `${e.action} ${e.target?.id}`).sort()).toEqual([
        "line_item.created inv_a:1",
        "line_item.created inv_a:2",
        "line_item.updated inv_a:2",
      ]);
    });

    it("gives the caller the same result as without Opentrail", async () => {
      const plain = await raw.insert(schema.notes).values({ body: "x" });
      const captured = await db.insert(schema.invoices).values(newInvoice());
      expect(typeof captured).toBe(typeof plain);
      if (provider !== "mysql") {
        const rows = await db.update(schema.invoices).set({ amount: 7 }).returning({ total: schema.invoices.amount });
        expect(rows).toEqual([{ total: 7 }]);
      }
    });

    it("records auto-increment rows", async () => {
      if (provider === "pg") {
        // Postgres gives no insert id without RETURNING.
        await db
          .insert(schema.products)
          .values({ name: "Pen", price: 10 })
          .returning({ productId: schema.products.id });
        await db.insert(schema.products).values({ name: "Ink", price: 5 });
        const [first, second] = await all();
        expect(first?.action).toBe("product.created");
        expect(first?.changes?.name).toEqual({ before: null, after: "Pen" });
        expect(second?.metadata).toMatchObject({ summary: true, rows: 1, reason: "inserted rows not identified" });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(".returning()"));
      } else if (provider === "mysql") {
        // insertId names the first row only: the next ids depend on auto_increment_increment.
        await db.insert(schema.products).values({ name: "Pen", price: 10 });
        await db.insert(schema.products).values([
          { name: "Ink", price: 5 },
          { name: "Pad", price: 3 },
        ]);
        const [row] = await raw.select().from(schema.products).where(eq(schema.products.name, "Pen"));
        const [first, second] = await all();
        expect(first?.target?.id).toBe(String(row.id));
        expect(first?.changes?.name).toEqual({ before: null, after: "Pen" });
        expect(second?.metadata).toMatchObject({ summary: true, rows: 2, reason: "inserted rows not identified" });
      } else {
        await db.insert(schema.products).values([
          { name: "Pen", price: 10 },
          { name: "Ink", price: 5 },
        ]);
        const rows = await raw.select().from(schema.products);
        const found = await all();
        expect(found.map((e) => e.target?.id).sort()).toEqual(rows.map((r: Any) => String(r.id)).sort());
        expect(found.map((e) => e.changes?.name?.after).sort()).toEqual(["Ink", "Pen"]);
      }
    });

    it("records an upsert that conflicts on another unique column as an update", async () => {
      const upsert = (name: string, returning = false) => {
        const q = db.insert(schema.accounts).values({ email: "a@x.et", name });
        const r =
          provider === "mysql"
            ? q.onDuplicateKeyUpdate({ set: { name } })
            : q.onConflictDoUpdate({ target: schema.accounts.email, set: { name } });
        return returning && provider !== "mysql" ? r.returning({ key: schema.accounts.id }) : r;
      };
      await upsert("Abebe");
      await upsert("Almaz");
      await upsert("Almaz");
      await upsert("Sara", true);
      const [row] = await raw.select().from(schema.accounts);
      const found = await all();
      expect(found.map((e) => `${e.action} ${e.target?.id}`)).toEqual([
        `account.created ${row.id}`,
        `account.updated ${row.id}`,
        `account.updated ${row.id}`,
      ]);
      expect(found[1]?.changes).toEqual({ name: { before: "Abebe", after: "Almaz" } });
      expect(found[2]?.changes).toEqual({ name: { before: "Almaz", after: "Sara" } });
    });

    it("records a summary when an upsert conflicts on a unique index Opentrail can't see", async () => {
      // The same table, described the way an app that declares the unique index only in SQL would.
      const loose: Any = accountsWithoutUnique(provider);
      const looseDb = withAudit(raw, audit, { tables: { accounts: true } });
      const upsert = (name: string) => {
        const q = looseDb.insert(loose).values({ email: "b@x.et", name });
        return provider === "mysql"
          ? q.onDuplicateKeyUpdate({ set: { name } })
          : q.onConflictDoUpdate({ target: loose.email, set: { name } });
      };
      await upsert("Abebe");
      await upsert("Almaz");
      const found = await all();
      expect(found.map((e) => e.action)).toEqual(["account.created", "account.updated"]);
      expect(found[1]?.metadata).toMatchObject({ summary: true, rows: 1, reason: "upserted rows not identified" });
    });

    it("keeps composite ids apart when a part holds a colon", async () => {
      await db.insert(schema.lineItems).values({ invoiceId: "inv:a", lineNo: 1, qty: 1 });
      await db.insert(schema.lineItems).values({ invoiceId: "inv\\b", lineNo: 2, qty: 1 });
      expect((await all()).map((e) => e.target?.id)).toEqual(["inv\\:a:1", "inv\\\\b:2"]);
    });

    it("applies redact.tables rules listed under the table name", async () => {
      const strict = makeAudit({ redact: { tables: { invoices: ["customer", { key: "amount", mode: "hash" }] } } });
      const strictDb = withAudit(raw, strict, { tables: { invoices: true } });
      await strictDb.insert(schema.invoices).values(newInvoice());
      const [event] = (await strict.query({ limit: 10 })).events;
      expect(event?.target?.type).toBe("invoice");
      expect(event?.changes?.customer).toEqual({ before: "[REDACTED]", after: "[REDACTED]" });
      expect(event?.changes?.amount?.after).toMatch(/^sha256:/);
      expect(event?.changes?.number?.after).toBe("INV-001");
    });

    it("records an upsert as a create or an update", async () => {
      const upsert = (amount: number) => {
        const q = db.insert(schema.invoices).values({ id: "inv_a", ...newInvoice({ amount }) });
        return provider === "mysql"
          ? q.onDuplicateKeyUpdate({ set: { amount } })
          : q.onConflictDoUpdate({ target: schema.invoices.id, set: { amount } });
      };
      await upsert(100);
      await upsert(150);
      await upsert(150);
      const found = await all();
      expect(found.map((e) => e.action)).toEqual(["invoice.created", "invoice.updated"]);
      expect(found[1]?.changes).toEqual({ amount: { before: 100, after: 150 } });
    });

    // Postgres has no UPDATE ... LIMIT, and SQLite only when compiled with it.
    it.runIf(provider === "mysql")("supports update and delete with orderBy and limit", async () => {
      await raw.insert(schema.invoices).values([
        { id: "inv_a", ...newInvoice() },
        { id: "inv_b", ...newInvoice() },
        { id: "inv_c", ...newInvoice() },
      ]);
      await db.update(schema.invoices).set({ status: "sent" }).orderBy(schema.invoices.id).limit(2);
      await db.delete(schema.invoices).orderBy(sql`${schema.invoices.id} desc`).limit(1);
      const found = await all();
      expect(found.map((e) => `${e.action} ${e.target?.id}`)).toEqual([
        "invoice.updated inv_a",
        "invoice.updated inv_b",
        "invoice.deleted inv_c",
      ]);
    });

    describe("transactions", () => {
      it("commits the change and its event together", async ({ skip }) => {
        if (tdb.syncTransactions) skip();
        await db.transaction(async (tx: Any) => {
          await tx.insert(schema.invoices).values({ id: "inv_a", ...newInvoice() });
          await tx.update(schema.invoices).set({ amount: 300 }).where(eq(schema.invoices.id, "inv_a"));
        });
        expect((await all()).map((e) => e.action)).toEqual(["invoice.created", "invoice.updated"]);
      });

      it("rolls back the event with the change", async ({ skip }) => {
        if (tdb.syncTransactions) skip();
        await db
          .transaction(async (tx: Any) => {
            await tx.insert(schema.invoices).values({ id: "inv_a", ...newInvoice() });
            throw new Error("roll back");
          })
          .catch(() => {});
        expect(await raw.select().from(schema.invoices)).toEqual([]);
        expect(await all()).toEqual([]);
      });

      it("rolls back the change when its event can't be written", async ({ skip }) => {
        if (tdb.syncTransactions) skip();
        const strict = makeAudit({
          actions: defineActions({ "product.created": { target: "product" } }),
          strictActions: true,
        });
        const strictDb = withAudit(raw, strict, { tables: { invoices: true } });
        await expect(
          strictDb.transaction(async (tx: Any) => {
            await tx.insert(schema.invoices).values(newInvoice());
          }),
        ).rejects.toThrow(/not declared/);
        expect(await raw.select().from(schema.invoices)).toEqual([]);
      });

      it("captures writes in nested transactions", async ({ skip }) => {
        if (tdb.syncTransactions) skip();
        await db.transaction(async (tx: Any) => {
          await tx.transaction(async (inner: Any) => {
            await inner.insert(schema.invoices).values({ id: "inv_a", ...newInvoice() });
          });
        });
        expect((await all()).map((e) => e.action)).toEqual(["invoice.created"]);
      });
    });

    it("warns instead of throwing when the event write fails outside a transaction", async () => {
      const down = makeAudit({
        database: {
          ...drizzleAdapter(raw),
          insert: async () => {
            throw new Error("database down");
          },
        },
      });
      const downDb = withAudit(raw, down, { tables: { invoices: true } });
      await downDb.insert(schema.invoices).values(newInvoice());
      expect(await raw.select().from(schema.invoices)).toHaveLength(1);
      expect(warn).toHaveBeenCalled();
    });

    it("supports .then, .catch and .finally on captured queries", async () => {
      const done = vi.fn();
      await db
        .insert(schema.invoices)
        .values({ id: "inv_a", ...newInvoice() })
        .finally(done);
      await db
        .insert(schema.invoices)
        .values({ id: "inv_a", ...newInvoice() })
        .catch(() => "duplicate");
      expect(done).toHaveBeenCalledOnce();
      expect((await all()).map((e) => e.action)).toEqual(["invoice.created"]);
    });

    it("records writes made with prepared statements", async () => {
      const insert = db
        .insert(schema.invoices)
        .values({ id: sql.placeholder("id"), number: sql.placeholder("number"), customer: "Abebe", amount: 100 })
        .prepare("insert_invoice");
      await insert.execute({ id: "inv_p1", number: "INV-P1" });
      await insert.execute({ id: "inv_p2", number: "INV-P2" });
      const update = db
        .update(schema.invoices)
        .set({ amount: sql.placeholder("amount") })
        .where(eq(schema.invoices.id, sql.placeholder("id")))
        .prepare("update_invoice");
      await update.execute({ id: "inv_p1", amount: 150 });
      const remove = db
        .delete(schema.invoices)
        .where(inArray(schema.invoices.id, [sql.placeholder("id"), "nobody"]))
        .prepare("delete_invoice");
      await remove.execute({ id: "inv_p2" });
      const events = await all();
      expect(events.map((e) => [e.action, e.target?.id])).toEqual([
        ["invoice.created", "inv_p1"],
        ["invoice.created", "inv_p2"],
        ["invoice.updated", "inv_p1"],
        ["invoice.deleted", "inv_p2"],
      ]);
      expect(events[0]?.changes?.number).toEqual({ before: null, after: "INV-P1" });
      expect(events[2]?.changes).toEqual({ amount: { before: 100, after: 150 } });
      expect(events[3]?.changes?.number).toEqual({ before: "INV-P2", after: null });
      if (target.name.includes("better-sqlite3")) {
        // A synchronous call can't wait for the event: it says so instead of skipping it.
        expect(() => update.run({ id: "inv_p1", amount: 1 })).toThrow("only when the query is awaited");
      }
    });

    it("uses inArray filters and deletes of many rows", async () => {
      await raw.insert(schema.invoices).values([
        { id: "inv_a", ...newInvoice() },
        { id: "inv_b", ...newInvoice() },
      ]);
      await db.delete(schema.invoices).where(inArray(schema.invoices.id, ["inv_a", "inv_b"]));
      expect((await all()).map((e) => `${e.action} ${e.target?.id}`).sort()).toEqual([
        "invoice.deleted inv_a",
        "invoice.deleted inv_b",
      ]);
    });

    if (target.name.includes("better-sqlite3")) {
      it("asks to await captured writes with a synchronous driver", () => {
        expect(() => db.insert(schema.invoices).values(newInvoice()).run()).toThrow(/awaited/);
        expect(() => db.insert(schema.notes).values({ body: "fine" }).run()).not.toThrow();
      });
    }

    if (target.name.includes("libsql")) {
      it("refuses db.batch with captured writes", async () => {
        expect(() => db.batch([db.insert(schema.invoices).values(newInvoice())])).toThrow(/batch/);
        await db.batch([db.insert(schema.notes).values({ body: "fine" })]);
      });
    }
  });
}

describe("withAudit options", () => {
  it("checks its options", async () => {
    const { singularTarget } = await import("../../src/drizzle/index");
    expect(singularTarget("invoices")).toBe("invoice");
    expect(singularTarget("categories")).toBe("category");
    expect(singularTarget("addresses")).toBe("address");
    expect(singularTarget("lineItems")).toBe("line_item");
    expect(singularTarget("status")).toBe("status");
  });

  it("refuses bad options and tables without a primary key", async () => {
    const { default: Database } = await import("better-sqlite3");
    const { drizzle } = await import("drizzle-orm/better-sqlite3");
    const { sqliteTable, text } = await import("drizzle-orm/sqlite-core");
    const raw = drizzle({ client: new Database(":memory:") });
    const audit = opentrail({ database: drizzleAdapter(raw) });
    expect(() => withAudit(raw, audit, { tables: {} })).toThrow(/at least one table/);
    expect(() => withAudit(raw, audit, { tables: { a: true }, maxRows: 0 })).toThrow(/maxRows/);
    const keyless = sqliteTable("keyless", { body: text("body") });
    const db = withAudit(raw, audit, { tables: { keyless: true } });
    expect(() => db.insert(keyless)).toThrow(/primary key/);
    const badTarget = withAudit(raw, audit, { tables: { keyless: { target: "Bad Name" } } });
    expect(() => badTarget.insert(keyless)).toThrow(/Invalid target/);
    // Reads pass straight through.
    raw.run(sql`create table keyless (body text)`);
    expect(await db.select().from(keyless)).toEqual([]);
  });
});
