import { DrizzleQueryError, eq, inArray, sql } from "drizzle-orm";
import { withReplicas as mysqlReplicas } from "drizzle-orm/mysql-core";
import * as pg from "drizzle-orm/pg-core";
import { withReplicas as sqliteReplicas } from "drizzle-orm/sqlite-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { drizzleAdapter, type WithAuditOptions, withAudit } from "../../src/drizzle/index";
import { auditTable } from "../../src/drizzle/schema";
import { type AuditEvent, defineActions, opentrail } from "../../src/index";
import { accountsWithoutUnique, appSchema, cascadeSchema } from "./setup/app-schema";
import { openDatabase, type TestDatabase, testDatabases } from "./setup/databases";
import { type RacingDb, racingDb } from "./setup/race";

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
      warn.mockClear();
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

    it("gives an insert awaited twice a new $defaultFn id each time, as Drizzle does", async () => {
      const insert = db.insert(schema.invoices).values(newInvoice());
      await insert;
      await insert;
      const rows = await raw.select().from(schema.invoices);
      expect(rows).toHaveLength(2);
      const ids = new Set(rows.map((r: { id: string }) => r.id));
      expect(ids.size).toBe(2);
      expect(new Set((await all()).map((e) => e.target?.id))).toEqual(ids);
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

    it("takes the context for a query the callback returns without awaiting it", async () => {
      await audit.withContext({ actor: { type: "user", id: "user_1" }, organizationId: "org_1" }, () =>
        db.insert(schema.invoices).values(newInvoice()),
      );
      const [event] = await all();
      expect(event?.actor).toEqual({ type: "user", id: "user_1" });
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

    it("finds an upsert's row by its unique column when the database makes the id", async () => {
      const table = schema.subscribers;
      const cdb = withAudit(raw, audit, { tables: { subscribers: true } });
      const insert = (...rows: [email: string, plan: string][]) =>
        cdb.insert(table).values(rows.map(([email, plan]) => ({ email, plan })));
      const upsert = (email: string, plan: string) =>
        provider === "mysql"
          ? insert([email, plan]).onDuplicateKeyUpdate({ set: { plan } })
          : insert([email, plan]).onConflictDoUpdate({ target: table.email, set: { plan } });
      const orIgnore = (...rows: [string, string][]) =>
        provider === "mysql"
          ? cdb
              .insert(table)
              .ignore()
              .values(rows.map(([email, plan]) => ({ email, plan })))
          : insert(...rows).onConflictDoNothing();
      await upsert("a@x.et", "free");
      await upsert("a@x.et", "pro");
      await orIgnore(["a@x.et", "team"]);
      await orIgnore(["a@x.et", "team"], ["b@x.et", "team"]);
      const id = Object.fromEntries((await raw.select().from(table)).map((r: Any) => [r.email, String(r.id)]));
      const events = await all();
      expect(events.map((e) => `${e.action} ${e.target?.id}`)).toEqual([
        `subscriber.created ${id["a@x.et"]}`,
        `subscriber.updated ${id["a@x.et"]}`,
        `subscriber.created ${id["b@x.et"]}`,
      ]);
      expect(events[1]?.changes).toEqual({ plan: { before: "free", after: "pro" } });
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
      // Postgres and SQLite name the column in the statement itself.
      if (provider !== "mysql") expect(found[1]?.changes).toEqual({ name: { before: "Abebe", after: "Almaz" } });
      else expect(found[1]?.metadata).toMatchObject({ summary: true, rows: 1, reason: "upserted rows not identified" });
    });

    it("keeps composite ids apart when a part holds a colon", async () => {
      await db.insert(schema.lineItems).values({ invoiceId: "inv:a", lineNo: 1, qty: 1 });
      await db.insert(schema.lineItems).values({ invoiceId: "inv\\b", lineNo: 2, qty: 1 });
      expect((await all()).map((e) => e.target?.id)).toEqual(["inv\\:a:1", "inv\\\\b:2"]);
    });

    it("applies redact.tables rules listed under the table name", async () => {
      const strict = makeAudit({
        secret: "an-app-secret-of-at-least-32-chars!!",
        redact: { tables: { invoices: ["customer", { key: "amount", mode: "hash" }] } },
      });
      const strictDb = withAudit(raw, strict, { tables: { invoices: true } });
      await strictDb.insert(schema.invoices).values(newInvoice());
      const [event] = (await strict.query({ limit: 10 })).events;
      expect(event?.target?.type).toBe("invoice");
      expect(event?.changes?.customer).toEqual({ before: "[REDACTED]", after: "[REDACTED]" });
      expect(event?.changes?.amount?.after).toMatch(/^hmac-sha256:/);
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

      it("writes in a transaction it wraps, so the event rolls back with the change", async ({ skip }) => {
        if (tdb.syncTransactions) skip();
        // A transaction the app opened on the plain db, wrapped afterwards.
        const wrapped = (tx: Any) => withAudit(tx, audit, { tables: { invoices: true } });
        await raw
          .transaction(async (tx: Any) => {
            await wrapped(tx)
              .insert(schema.invoices)
              .values({ id: "inv_a", ...newInvoice() });
            throw new Error("roll back");
          })
          .catch(() => {});
        expect(await raw.select().from(schema.invoices)).toEqual([]);
        expect(await all()).toEqual([]);
        await raw.transaction(async (tx: Any) => {
          await wrapped(tx)
            .insert(schema.invoices)
            .values({ id: "inv_b", ...newInvoice() });
        });
        expect((await all()).map((e) => e.target?.id)).toEqual(["inv_b"]);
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

      it("rolls back an update or delete outside a transaction when its event can't be written", async ({ skip }) => {
        // better-sqlite3 has no transaction that can wait for the event: its writes stay as they were.
        if (tdb.syncTransactions) skip();
        await raw.insert(schema.invoices).values({ id: "inv_a", ...newInvoice() });
        const strict = makeAudit({
          actions: defineActions({ "product.created": { target: "product" } }),
          strictActions: true,
        });
        const byId = eq(schema.invoices.id, "inv_a");
        const strictDb = withAudit(raw, strict, { tables: { invoices: true } });
        await expect(strictDb.update(schema.invoices).set({ amount: 999 }).where(byId)).rejects.toThrow(/not declared/);
        await expect(strictDb.delete(schema.invoices).where(byId)).rejects.toThrow(/not declared/);
        expect((await raw.select().from(schema.invoices))[0]).toMatchObject({ amount: 100 });
        // Without its own transaction, the change stays and only the event is lost.
        const loose = withAudit(raw, strict, { tables: { invoices: true }, transaction: false });
        await expect(loose.update(schema.invoices).set({ amount: 999 }).where(byId)).rejects.toThrow(/not declared/);
        expect((await raw.select().from(schema.invoices))[0]).toMatchObject({ amount: 999 });
      });

      it("records as before, with one warning, on a driver without transactions", async ({ skip }) => {
        if (tdb.syncTransactions) skip();
        await raw.insert(schema.invoices).values({ id: "inv_a", ...newInvoice() });
        // Like neon-http and D1, whose transaction() throws.
        const noTx = new Proxy(raw, {
          get(t, prop) {
            if (prop === "transaction") {
              return () => {
                throw new Error("No transactions support in this driver");
              };
            }
            const value = Reflect.get(t, prop, t);
            return typeof value === "function" ? value.bind(t) : value;
          },
        });
        const cdb = withAudit(noTx, audit, { tables: { invoices: true } });
        const byId = eq(schema.invoices.id, "inv_a");
        await cdb.update(schema.invoices).set({ amount: 110 }).where(byId);
        await cdb.update(schema.invoices).set({ amount: 120 }).where(byId);
        expect((await all()).map((e) => e.changes?.amount)).toEqual([
          { before: 100, after: 110 },
          { before: 110, after: 120 },
        ]);
        expect(warn.mock.calls.filter(([m]) => String(m).includes("no transactions"))).toHaveLength(1);
      });

      it("reads from the primary of a db with replicas, which may lag behind", async () => {
        const withReplicas = { pg: pg.withReplicas, mysql: mysqlReplicas, sqlite: sqliteReplicas }[target.provider] as (
          primary: Any,
          replicas: [Any],
        ) => Any;
        const replica = new Proxy(raw, {
          get(t, prop) {
            if (prop === "select") {
              return () => {
                throw new Error("read from a replica");
              };
            }
            const value = Reflect.get(t, prop, t);
            return typeof value === "function" ? value.bind(t) : value;
          },
        });
        const spread = withReplicas(raw, [replica]);
        const own = makeAudit({ database: drizzleAdapter(spread) });
        const byId = eq(schema.invoices.id, "inv_a");
        for (const transaction of [undefined, false] as const) {
          const cdb = withAudit(spread, own, {
            tables: { invoices: true },
            ...(transaction === false && { transaction }),
          });
          await cdb.insert(schema.invoices).values({ id: "inv_a", ...newInvoice() });
          await cdb.update(schema.invoices).set({ amount: 110 }).where(byId);
          // The app's way to read or write on the primary is recorded too.
          await cdb.$primary.update(schema.invoices).set({ amount: 120 }).where(byId);
          await cdb.delete(schema.invoices).where(byId);
          // The app's own reads still go to a replica.
          expect(() => cdb.select()).toThrow("read from a replica");
          const recorded = (await own.query({ limit: 100 })).events.reverse();
          expect(recorded.map((e) => [e.action, e.changes?.amount])).toEqual([
            ["invoice.created", { before: null, after: 100 }],
            ["invoice.updated", { before: 100, after: 110 }],
            ["invoice.updated", { before: 110, after: 120 }],
            ["invoice.deleted", { before: 120, after: null }],
          ]);
          await tdb.truncate([events]);
        }
      });

      it("throws when a transaction can't start, instead of going on without one", async ({ skip }) => {
        if (tdb.syncTransactions) skip();
        await raw.insert(schema.invoices).values({ id: "inv_a", ...newInvoice() });
        const failing = (error: Error) =>
          new Proxy(raw, {
            get(t, prop) {
              if (prop === "transaction") return async () => Promise.reject(error);
              const value = Reflect.get(t, prop, t);
              return typeof value === "function" ? value.bind(t) : value;
            },
          });
        const byId = eq(schema.invoices.id, "inv_a");
        const set = { amount: 110 };
        // A busy pool. Drizzle's own message holds the query, which says "transaction" on MySQL.
        const busy = new DrizzleQueryError(
          "start transaction",
          [],
          new Error("timeout exceeded when trying to connect"),
        );
        const cdb = withAudit(failing(busy), audit, { tables: { invoices: true } });
        await expect(cdb.update(schema.invoices).set(set).where(byId)).rejects.toBe(busy);
        expect((await raw.select().from(schema.invoices))[0]).toMatchObject({ amount: 100 });
        expect(await all()).toHaveLength(0);
        expect(warn).not.toHaveBeenCalled();
        // As Cloudflare D1 refuses it.
        const d1 = new DrizzleQueryError(
          "begin",
          [],
          new Error("D1_ERROR: To execute a transaction, please use the API"),
        );
        const ddb = withAudit(failing(d1), audit, { tables: { invoices: true } });
        await ddb.update(schema.invoices).set(set).where(byId);
        expect((await all()).map((e) => e.changes?.amount)).toEqual([{ before: 100, after: 110 }]);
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

    it("refuses a write inside another query, which it can't record", async () => {
      await raw.insert(schema.invoices).values({ id: "inv_a", ...newInvoice() });
      const byId = eq(schema.invoices.id, "inv_a");
      const update = () => db.update(schema.invoices).set({ amount: 999 }).where(byId);
      const refused = /change to "invoices" inside another query/;
      expect(() => db.$with("changed").as(update())).toThrow(refused);
      expect(() => sql`explain ${update()}`.getSQL().toQuery(raw.dialect)).toThrow(refused);
      expect(await raw.select().from(schema.invoices)).toMatchObject([{ amount: 100 }]);
      // Its SQL can still be read, and other queries go in as before.
      expect(update().toSQL().sql).toMatch(/update/i);
      const cheap = db.$with("cheap").as(raw.select().from(schema.invoices));
      expect(await db.with(cheap).select().from(cheap)).toHaveLength(1);
    });

    it("keeps no insert whose event can't be written, unless transaction is off", async () => {
      const down = makeAudit({
        database: {
          ...drizzleAdapter(raw),
          insert: async () => {
            throw new Error("database down");
          },
        },
      });
      if (raw.resultKind !== "sync") {
        const downDb = withAudit(raw, down, { tables: { invoices: true } });
        const insert = () => downDb.insert(schema.invoices).values(newInvoice());
        await expect(insert()).rejects.toThrow(/Failed to write audit event/);
        await expect(insert().execute()).rejects.toThrow(/Failed to write audit event/);
        await expect(insert().prepare("down_insert").execute()).rejects.toThrow(/Failed to write audit event/);
        expect(await raw.select().from(schema.invoices)).toEqual([]);
      }
      // Without a transaction, and on a driver whose transactions can't wait for the event, the row stays.
      const looseDb = withAudit(raw, down, { tables: { invoices: true }, transaction: false });
      await looseDb.insert(schema.invoices).values(newInvoice());
      expect(await raw.select().from(schema.invoices)).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(
        '[opentrail] Failed to write audit event. Not stored: "invoice.created". Reason: database down',
      );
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

    it("reads, changes and reads again with no other write in between on a synchronous driver", async ({ skip }) => {
      if (!tdb.syncTransactions) skip();
      const byId = eq(schema.invoices.id, "inv_s");
      await raw.insert(schema.invoices).values({ id: "inv_s", ...newInvoice() });
      // Another request on the same connection writes as soon as Opentrail reads the invoice.
      const client = raw.$client;
      const prepare = client.prepare;
      let armed = true;
      client.prepare = function (this: Any, source: string) {
        const statement = prepare.call(this, source);
        if (armed && /^select .* from "invoices"/i.test(source)) {
          armed = false;
          queueMicrotask(() => raw.update(schema.invoices).set({ customer: "Sara" }).where(byId).run());
        }
        return statement;
      };
      try {
        await db.update(schema.invoices).set({ amount: 1 }).where(byId);
      } finally {
        client.prepare = prepare;
      }
      // The event shows this statement's change only; the other write came after it committed.
      expect((await all()).map((e) => e.changes)).toEqual([{ amount: { before: 100, after: 1 } }]);
      expect((await raw.select().from(schema.invoices).where(byId))[0]).toMatchObject({ customer: "Sara", amount: 1 });
    });

    it("warns once that a synchronous driver writes the event right after it commits", ({ skip }) => {
      if (!tdb.syncTransactions) skip();
      const warned = () => warn.mock.calls.filter(([m]) => String(m).includes("right after it commits")).length;
      withAudit(raw, audit, { tables: { invoices: true } });
      expect(warned()).toBe(1);
      // With transaction: false the app asked for that.
      withAudit(raw, audit, { tables: { invoices: true }, transaction: false });
      expect(warned()).toBe(1);
    });

    it("runs a prepared execute() once awaited on a synchronous driver, and says why sync() can't", async ({
      skip,
    }) => {
      if (!tdb.syncTransactions) skip();
      const byId = eq(schema.invoices.id, "inv_e");
      await raw.insert(schema.invoices).values({ id: "inv_e", ...newInvoice() });
      const update = db
        .update(schema.invoices)
        .set({ amount: sql.placeholder("amount") })
        .where(byId)
        .prepare();
      const pending = update.execute({ amount: 5 });
      expect(() => pending.sync()).toThrow("only when the query is awaited");
      // Nothing ran: as with Drizzle's own, the write waits until it is awaited.
      expect(await all()).toEqual([]);
      expect((await raw.select().from(schema.invoices).where(byId))[0]?.amount).toBe(100);
      await pending;
      expect((await all()).map((e) => e.changes)).toEqual([{ amount: { before: 100, after: 5 } }]);
    });

    if (target.name.includes("libsql")) {
      it("refuses db.batch with captured writes", async () => {
        expect(() => db.batch([db.insert(schema.invoices).values(newInvoice())])).toThrow(/batch/);
        await db.batch([db.insert(schema.notes).values({ body: "fine" })]);
      });
    }

    describe("foreign keys", () => {
      const c = cascadeSchema(provider);
      const captured = {
        teams: true,
        members: true,
        tasks: true,
        badges: true,
        labels: true,
        boards: true,
        cards: true,
        chairs: true,
      } as const;
      let cdb: Any;
      const list = (events: AuditEvent[]) => events.map((e) => `${e.action} ${e.target?.id ?? ""}`.trim());
      const deletedWithTeam = [
        "badge.updated b1",
        "label.deleted l1",
        "member.deleted m1",
        "task.deleted k1",
        "team.deleted t1",
      ];

      beforeAll(async () => {
        await tdb.createTables(c);
        // SQLite only follows foreign keys when asked.
        if (provider === "sqlite") await tdb.exec("PRAGMA foreign_keys = ON");
      });
      afterAll(async () => {
        if (provider === "sqlite") await tdb.exec("PRAGMA foreign_keys = OFF");
      });
      beforeEach(async () => {
        await tdb.truncate(Object.values(c));
        cdb = withAudit(raw, audit, { tables: captured, schema: c });
        await raw.insert(c.teams).values([
          { id: "t1", code: "red", name: "Red" },
          { id: "t2", code: "blue", name: "Blue" },
        ]);
        await raw.insert(c.members).values([
          { id: "m1", teamId: "t1", name: "Abebe" },
          { id: "m2", teamId: "t2", name: "Sara" },
        ]);
        await raw.insert(c.projects).values({ id: "p1", teamId: "t1" });
        await raw.insert(c.tasks).values({ id: "k1", projectId: "p1", title: "Plan" });
        await raw.insert(c.badges).values([
          { id: "b1", memberId: "m1", label: "Lead" },
          { id: "b2", memberId: "m2", label: "New" },
        ]);
        await raw.insert(c.labels).values({ id: "l1", teamCode: "red" });
      });

      it("records the rows a delete removes or changes through foreign keys", async () => {
        await cdb.delete(c.teams).where(eq(c.teams.id, "t1"));
        const events = await all();
        expect(events[0]?.action).toBe("team.deleted");
        // Members and labels by ON DELETE CASCADE, tasks through projects, which isn't captured,
        // and badges by ON DELETE SET NULL. The other team's rows are left alone.
        expect(list(events).sort()).toEqual(deletedWithTeam);
        const by = (id: string) => events.find((e) => e.target?.id === id);
        expect(by("m1")?.changes?.name).toEqual({ before: "Abebe", after: null });
        expect(by("m1")?.metadata).toEqual({ cascadeFrom: "teams" });
        expect(by("k1")?.metadata).toEqual({ cascadeFrom: "teams" });
        expect(by("b1")?.changes).toEqual({ memberId: { before: "m1", after: null } });
      });

      it("records them when the delete is in a table it doesn't capture", async () => {
        await cdb.delete(c.projects).where(eq(c.projects.id, "p1"));
        const events = await all();
        expect(list(events)).toEqual(["task.deleted k1"]);
        expect(events[0]?.metadata).toEqual({ cascadeFrom: "projects" });
      });

      it("records rows an update changes through ON UPDATE CASCADE", async () => {
        await cdb.update(c.teams).set({ code: "crimson" }).where(eq(c.teams.id, "t1"));
        const events = await all();
        expect(list(events)).toEqual(["team.updated t1", "label.updated l1"]);
        expect(events[1]?.changes).toEqual({ teamCode: { before: "red", after: "crimson" } });
        expect(events[1]?.metadata).toEqual({ cascadeFrom: "teams" });
      });

      /** A third team, whose code two chains of foreign keys follow: its board and the board's card, its desk and the desk's chair. */
      const seedChains = async () => {
        await raw.insert(c.teams).values({ id: "t3", code: "green", name: "Green" });
        await raw.insert(c.boards).values({ id: "g1", teamCode: "green" });
        await raw.insert(c.cards).values({ id: "c1", boardCode: "green" });
        await raw.insert(c.desks).values({ id: "d1", teamCode: "green" });
        await raw.insert(c.chairs).values({ id: "h1", deskCode: "green" });
      };

      it("follows ON UPDATE CASCADE more than one level down, through tables it doesn't capture too", async () => {
        await seedChains();
        await cdb.update(c.teams).set({ code: "olive" }).where(eq(c.teams.id, "t3"));
        const events = await all();
        expect(events[0]?.action).toBe("team.updated");
        // The board and its card follow the code; so do the desk, which isn't captured, and its chair.
        expect(list(events).slice(1).sort()).toEqual(["board.updated g1", "card.updated c1", "chair.updated h1"]);
        const by = (id: string) => events.find((e) => e.target?.id === id);
        expect(by("c1")?.changes).toEqual({ boardCode: { before: "green", after: "olive" } });
        expect(by("c1")?.metadata).toEqual({ cascadeFrom: "teams" });
        expect(by("h1")?.changes).toEqual({ deskCode: { before: "green", after: "olive" } });
      });

      it("follows a row ON DELETE SET NULL changes to the foreign keys that point at it", async () => {
        await seedChains();
        await cdb.delete(c.teams).where(eq(c.teams.id, "t3"));
        const events = await all();
        expect(events[0]?.action).toBe("team.deleted");
        // The desk loses the team's code, and its chair follows it to null.
        expect(list(events).slice(1).sort()).toEqual(["board.deleted g1", "card.deleted c1", "chair.updated h1"]);
        expect(events.find((e) => e.target?.id === "h1")?.changes).toEqual({
          deskCode: { before: "green", after: null },
        });
      });

      /** An insert that updates the row with the same id instead, in this database's words. */
      const upsert = (table: Any, values: Record<string, unknown>, set: Record<string, unknown>) =>
        provider === "mysql"
          ? cdb.insert(table).values(values).onDuplicateKeyUpdate({ set })
          : cdb.insert(table).values(values).onConflictDoUpdate({ target: table.id, set });

      it("follows the foreign keys an upsert's update sets off", async () => {
        await seedChains();
        await upsert(c.teams, { id: "t3", code: "olive", name: "Green" }, { code: "olive" });
        const events = await all();
        expect(events[0]?.action).toBe("team.updated");
        expect(list(events).slice(1).sort()).toEqual(["board.updated g1", "card.updated c1", "chair.updated h1"]);
        const h1 = events.find((e) => e.target?.id === "h1");
        expect(h1?.changes).toEqual({ deskCode: { before: "green", after: "olive" } });
        expect(h1?.metadata).toEqual({ cascadeFrom: "teams" });
      });

      it("follows them from an upsert on a table it doesn't capture, and leaves its other inserts alone", async () => {
        await seedChains();
        await upsert(c.desks, { id: "d1", teamCode: null }, { teamCode: null });
        const events = await all();
        expect(list(events)).toEqual(["chair.updated h1"]);
        expect(events[0]?.changes).toEqual({ deskCode: { before: "green", after: null } });
        expect(events[0]?.metadata).toEqual({ cascadeFrom: "desks" });
        // A plain insert there records nothing, and a synchronous driver's .run() works as without Opentrail.
        await cdb.insert(c.desks).values({ id: "d2", teamCode: null });
        if (tdb.syncTransactions) cdb.insert(c.desks).values({ id: "d3", teamCode: null }).run();
        expect(await all()).toHaveLength(1);
      });

      it("records them in the transaction, and rolls them back with it", async ({ skip }) => {
        if (tdb.syncTransactions) skip();
        await expect(
          cdb.transaction(async (tx: Any) => {
            await tx.delete(c.teams).where(eq(c.teams.id, "t1"));
            throw new Error("undo");
          }),
        ).rejects.toThrow("undo");
        expect(await all()).toEqual([]);
        expect(await raw.select().from(c.members)).toHaveLength(2);
        await cdb.transaction(async (tx: Any) => {
          await tx.delete(c.teams).where(eq(c.teams.id, "t1"));
        });
        expect(list(await all()).sort()).toEqual(deletedWithTeam);
      });

      it("records a summary for cascaded rows above maxRows", async () => {
        await raw.insert(c.members).values([
          { id: "m3", teamId: "t1", name: "Dawit" },
          { id: "m4", teamId: "t1", name: "Hana" },
        ]);
        cdb = withAudit(raw, audit, { tables: captured, schema: c, maxRows: 2 });
        await cdb.delete(c.teams).where(eq(c.teams.id, "t1"));
        const events = await all();
        const members = events.filter((e) => e.action === "member.deleted");
        expect(members).toHaveLength(1);
        expect(members[0]?.metadata).toMatchObject({ summary: true, table: "members", rows: 3, cascadeFrom: "teams" });
        // Badges hang off the members that were summed up, so they are summed up too.
        const badges = events.filter((e) => e.action === "badge.updated");
        expect(badges).toHaveLength(1);
        expect(badges[0]?.metadata).toMatchObject({ summary: true, table: "badges", cascadeFrom: "teams" });
        expect(
          list(events)
            .filter((e) => !e.startsWith("member") && !e.startsWith("badge"))
            .sort(),
        ).toEqual(["label.deleted l1", "task.deleted k1", "team.deleted t1"]);
      });

      it("warns once when it can't see the other tables", async () => {
        cdb = withAudit(raw, audit, { tables: captured });
        await cdb.delete(c.teams).where(eq(c.teams.id, "t1"));
        await cdb.delete(c.teams).where(eq(c.teams.id, "t2"));
        expect(warn.mock.calls.filter(([m]) => String(m).includes("schema"))).toHaveLength(1);
        expect(list(await all()).sort()).toEqual(["team.deleted t1", "team.deleted t2"]);
      });
    });

    // Biome doesn't take describe.skipIf for a describe, and calls hooks in it duplicates.
    if (provider === "pg")
      describe("tables in schemas, and aliases", () => {
        const users = pg.pgTable("users", { id: pg.integer("id").primaryKey(), email: pg.text("email") });
        const crmUsers = pg
          .pgSchema("crm")
          .table("users", { id: pg.text("code").primaryKey(), email: pg.text("email") });
        const crmNotes = pg.pgSchema("crm").table("notes", {
          id: pg.integer("id").primaryKey(),
          userId: pg.text("user_id").references(() => crmUsers.id, { onDelete: "cascade" }),
        });
        const both = { users, crmUsers, crmNotes };
        const list = async () =>
          (await all()).map((e) => {
            const changes = Object.entries(e.changes ?? {}).map(([k, c]) => `${k}: ${c.before} -> ${c.after}`);
            return `${e.action} ${e.target?.id} (${changes.sort().join(", ")})`;
          });

        beforeEach(async () => {
          for (const statement of [
            "DROP SCHEMA IF EXISTS crm CASCADE",
            "DROP TABLE IF EXISTS users",
            "CREATE SCHEMA crm",
            "CREATE TABLE users (id int PRIMARY KEY, email text)",
            "CREATE TABLE crm.users (code text PRIMARY KEY, email text)",
            "CREATE TABLE crm.notes (id int PRIMARY KEY, user_id text REFERENCES crm.users ON DELETE CASCADE)",
            "INSERT INTO users VALUES (1, 'old')",
            "INSERT INTO crm.users VALUES ('a', 'old')",
            "INSERT INTO crm.notes VALUES (7, 'a')",
          ])
            await tdb.exec(statement);
        });
        afterAll(async () => {
          await tdb.exec("DROP SCHEMA IF EXISTS crm CASCADE");
          await tdb.exec("DROP TABLE IF EXISTS users");
        });

        it("records only the listed one of two tables with the same name", async () => {
          const cdb = withAudit(raw, audit, { tables: { users: true }, schema: both });
          // Whichever is written first.
          await cdb.update(crmUsers).set({ email: "new" }).where(eq(crmUsers.id, "a"));
          await cdb.insert(crmUsers).values({ id: "b", email: "b" });
          await cdb.update(users).set({ email: "new" }).where(eq(users.id, 1));
          await cdb.delete(crmUsers);
          expect(await list()).toEqual(["user.updated 1 (email: old -> new)"]);
          expect(await raw.select().from(crmUsers)).toEqual([]);
        });

        it("records a table in a schema by its full name, with what its foreign keys change", async () => {
          const cdb = withAudit(raw, audit, {
            tables: { users: true, "crm.users": { target: "contact" }, "crm.notes": true },
            schema: both,
          });
          await cdb.update(crmUsers).set({ email: "new" }).where(eq(crmUsers.id, "a"));
          await cdb.update(users).set({ email: "new" }).where(eq(users.id, 1));
          await cdb.delete(crmUsers).where(eq(crmUsers.id, "a"));
          expect(await list()).toEqual([
            "contact.updated a (email: old -> new)",
            "user.updated 1 (email: old -> new)",
            "contact.deleted a (email: new -> null, id: a -> null)",
            "note.deleted 7 (id: 7 -> null, userId: a -> null)",
          ]);
          expect((await all())[3]?.metadata).toEqual({ cascadeFrom: "crm.users" });
        });

        it("records a table in a schema by its short name when no other table has it", async () => {
          const cdb = withAudit(raw, audit, { tables: { users: true }, schema: { crmUsers, crmNotes } });
          await cdb.update(crmUsers).set({ email: "new" }).where(eq(crmUsers.id, "a"));
          expect(await list()).toEqual(["user.updated a (email: old -> new)"]);
        });

        it("applies redact.tables rules listed by either name of a table in a schema", async () => {
          for (const listed of ["crm.users", "users"]) {
            const redacting = makeAudit({ redact: { tables: { [listed]: ["email"] } } });
            const cdb = withAudit(raw, redacting, {
              tables: { "crm.users": { target: "contact" } },
              schema: { crmUsers },
            });
            await cdb.update(crmUsers).set({ email: listed }).where(eq(crmUsers.id, "a"));
          }
          expect(await list()).toEqual([
            "contact.updated a (email: [REDACTED] -> [REDACTED])",
            "contact.updated a (email: [REDACTED] -> [REDACTED])",
          ]);
        });

        it("records an update through an alias", async () => {
          const cdb = withAudit(raw, audit, { tables: { users: true }, schema: both });
          const u = pg.alias(users, "u");
          await cdb.update(users).set({ email: "first" }).where(eq(users.id, 1));
          await cdb.update(u).set({ email: "new" }).where(eq(u.id, 1));
          expect(await list()).toEqual([
            "user.updated 1 (email: old -> first)",
            "user.updated 1 (email: first -> new)",
          ]);
        });
      });

    describe("writes at the same time", () => {
      let rdb: RacingDb | undefined;
      beforeAll(async () => {
        rdb = await racingDb(target.name);
        if (rdb) await tdb.createTables(cascadeSchema(provider));
      });
      afterAll(async () => {
        await rdb?.close();
      });
      const invoices = { invoices: { ignore: ["updatedAt"] } };
      const byId = eq(schema.invoices.id, "inv_r");
      const read = async () => (await raw.select().from(schema.invoices).where(byId))[0];
      const setCustomer = () => raw.update(schema.invoices).set({ customer: "Sara" }).where(byId);
      /** The racing db, after adding the invoice; skips where no pool can be wrapped. */
      const ready = async (skip: () => void): Promise<RacingDb> => {
        if (!rdb) skip();
        await raw.insert(schema.invoices).values({ id: "inv_r", ...newInvoice() });
        return rdb as RacingDb;
      };

      // Each case runs inside the app's transaction, and outside one, where Opentrail opens its own.
      for (const inApp of [true, false]) {
        const where = inApp ? "in the app's transaction" : "outside a transaction";
        // MySQL's REPEATABLE READ locks the gaps between rows too, so no other transaction could add one.
        const within = (cdb: Any, fn: (c: Any) => Promise<unknown>) =>
          inApp
            ? cdb.transaction(fn, provider === "mysql" ? { isolationLevel: "read committed" } : undefined)
            : fn(cdb);

        it(`locks the row an update reads, so another write waits (${where})`, async ({ skip }) => {
          const r = await ready(skip);
          const race = r.arm("invoices", setCustomer);
          await within(withAudit(r.db, audit, { tables: invoices }), (c) =>
            c.update(schema.invoices).set({ amount: 120 }).where(byId),
          );
          expect(await race.other).toBe("done");
          expect(race.blocked).toBe(true);
          expect((await all()).map((e) => e.changes)).toEqual([{ amount: { before: 100, after: 120 } }]);
          expect(await read()).toMatchObject({ customer: "Sara", amount: 120 });
        });

        it(`locks the row a delete reads (${where})`, async ({ skip }) => {
          const r = await ready(skip);
          const race = r.arm("invoices", setCustomer);
          await within(withAudit(r.db, audit, { tables: invoices }), (c) => c.delete(schema.invoices).where(byId));
          // The other write waited for the delete, then found no row.
          expect(await race.other).toBe("done");
          expect(race.blocked).toBe(true);
          expect(await read()).toBeUndefined();
          expect((await all())[0]?.changes?.customer).toEqual({ before: "Abebe", after: null });
        });

        it(`locks the rows an update finds by a filter (${where})`, async ({ skip }) => {
          const r = await ready(skip);
          const race = r.arm("invoices", () => raw.update(schema.invoices).set({ status: "sent" }).where(byId));
          await within(withAudit(r.db, audit, { tables: invoices }), (c) =>
            c.update(schema.invoices).set({ amount: 120 }).where(eq(schema.invoices.customer, "Abebe")),
          );
          expect(await race.other).toBe("done");
          expect(race.blocked).toBe(true);
          expect((await all()).map((e) => e.changes)).toEqual([{ amount: { before: 100, after: 120 } }]);
          expect(await read()).toMatchObject({ status: "sent", amount: 120 });
        });

        it(`records a summary for rows another transaction adds while an update runs (${where})`, async ({ skip }) => {
          const r = await ready(skip);
          const race = r.arm("invoices", () =>
            raw.insert(schema.invoices).values({ id: "inv_p", ...newInvoice({ number: "INV-002" }) }),
          );
          await within(withAudit(r.db, audit, { tables: invoices }), (c) =>
            c.update(schema.invoices).set({ amount: 120 }).where(eq(schema.invoices.customer, "Abebe")),
          );
          expect(await race.other).toBe("done");
          // The update changed both rows, but Opentrail read only the first.
          expect((await raw.select().from(schema.invoices)).map((row: Any) => row.amount)).toEqual([120, 120]);
          const events = await all();
          expect(events.map((e) => e.target?.id ?? "summary")).toEqual(["inv_r", "summary"]);
          expect(events[1]?.metadata).toMatchObject({ summary: true, rows: 1 });
        });
      }

      describe.skipIf(provider !== "pg")("rows that point at the row", () => {
        const c = cascadeSchema("pg") as Any;
        const teams = { teams: true, members: true } as const;
        const t1 = eq(c.teams.id, "t1");
        const addMember = (db: Any, id: string) => db.insert(c.members).values({ id, teamId: "t1", name: "Sara" });
        const captured = (r: RacingDb) => withAudit(r.db, audit, { tables: teams, schema: c });
        const readyTeams = async (skip: () => void): Promise<RacingDb> => {
          if (!rdb) skip();
          await tdb.truncate(Object.values(c));
          await raw.insert(c.teams).values({ id: "t1", code: "red", name: "Red" });
          return rdb as RacingDb;
        };

        it("doesn't deadlock two transactions that each add a row and then update its parent", async ({ skip }) => {
          const cdb = captured(await readyTeams(skip));
          let added = 0;
          let bothAdded = () => {};
          const both = new Promise<void>((resolve) => (bothAdded = resolve));
          const join = (id: string) =>
            cdb.transaction(async (tx: Any) => {
              await addMember(tx, id);
              if (++added === 2) bothAdded();
              await both;
              await tx
                .update(c.teams)
                .set({ name: `Red, joined by ${id}` })
                .where(t1);
            });
          await Promise.all([join("m1"), join("m2")]);
          expect((await all()).map((e) => `${e.action} ${e.target?.id}`).sort()).toEqual([
            "member.created m1",
            "member.created m2",
            "team.updated t1",
            "team.updated t1",
          ]);
        });

        it("lets another transaction add one while the row's name changes, and an upsert's", async ({ skip }) => {
          const r = await readyTeams(skip);
          const cdb = captured(r);
          const update = r.arm("teams", () => addMember(raw, "m1"));
          await cdb.update(c.teams).set({ name: "Crimson" }).where(t1);
          expect(update.blocked).toBe(false);
          const upsert = r.arm("teams", () => addMember(raw, "m2"));
          await cdb
            .insert(c.teams)
            .values({ id: "t1", code: "red", name: "Scarlet" })
            .onConflictDoUpdate({ target: c.teams.id, set: { name: "Scarlet" } });
          expect(upsert.blocked).toBe(false);
        });

        it("holds them back while the row's key changes or it is deleted", async ({ skip }) => {
          const r = await readyTeams(skip);
          const cdb = captured(r);
          const update = r.arm("teams", () => addMember(raw, "m1"));
          await cdb.update(c.teams).set({ code: "crimson" }).where(t1);
          expect(await update.other).toBe("done");
          expect(update.blocked).toBe(true);
          const remove = r.arm("teams", () => addMember(raw, "m2"));
          await cdb.delete(c.teams).where(t1);
          expect(await remove.other).toBeInstanceOf(Error);
          expect(remove.blocked).toBe(true);
        });

        it("locks nothing for an insert that leaves existing rows alone", async ({ skip }) => {
          const r = await readyTeams(skip);
          const race = r.arm("teams", () => raw.update(c.teams).set({ name: "Crimson" }).where(t1));
          await captured(r).insert(c.teams).values({ id: "t1", code: "red", name: "Red" }).onConflictDoNothing();
          expect(await race.other).toBe("done");
          expect(race.blocked).toBe(false);
        });
      });

      for (const inApp of [true, false]) {
        const where = inApp ? "in the app's transaction" : "outside a transaction";
        const within = (cdb: Any, fn: (c: Any) => Promise<unknown>) => (inApp ? cdb.transaction(fn) : fn(cdb));

        it(`doesn't take a row another transaction just added for one an upsert created (${where})`, async ({
          skip,
        }) => {
          const r = await ready(skip);
          const race = r.arm("invoices", () => raw.insert(schema.invoices).values({ id: "inv_n", ...newInvoice() }));
          await within(withAudit(r.db, audit, { tables: invoices }), (c) => {
            const q = c.insert(schema.invoices).values({ id: "inv_n", ...newInvoice({ amount: 120 }) });
            const set = { amount: 120 };
            return provider === "mysql"
              ? q.onDuplicateKeyUpdate({ set })
              : q.onConflictDoUpdate({ target: schema.invoices.id, set });
          });
          expect(await race.other).toBe("done");
          const events = await all();
          expect(events.map((e) => `${e.action} ${e.target?.id}`)).toEqual(["invoice.updated inv_n"]);
          // Its old values were never read.
          expect(events[0]?.changes).toBeUndefined();
          expect(events[0]?.metadata?.reason).toMatch(/another transaction added/);
        });

        it(`records nothing for a row another transaction added before an insert that skips it (${where})`, async ({
          skip,
        }) => {
          const r = await ready(skip);
          const race = r.arm("invoices", () => raw.insert(schema.invoices).values({ id: "inv_n", ...newInvoice() }));
          await within(withAudit(r.db, audit, { tables: invoices }), (c) => {
            const row = { id: "inv_n", ...newInvoice({ amount: 120 }) };
            return provider === "mysql"
              ? c.insert(schema.invoices).ignore().values(row)
              : c.insert(schema.invoices).values(row).onConflictDoNothing();
          });
          expect(await race.other).toBe("done");
          expect(await all()).toEqual([]);
        });
      }

      // REPEATABLE READ is what a MySQL transaction gets unless the app asks for another level.
      describe.skipIf(provider !== "mysql")("in MySQL's REPEATABLE READ", () => {
        const c = cascadeSchema("mysql") as Any;
        const upsert = (db: Any, id: string, amount: number) =>
          db
            .insert(schema.invoices)
            .values({ id, ...newInvoice({ amount }) })
            .onDuplicateKeyUpdate({ set: { amount } });

        it("doesn't deadlock transactions that upsert different new rows", async ({ skip }) => {
          const r = await ready(skip);
          const race = r.arm("invoices", () => raw.insert(schema.invoices).values({ id: "inv_y", ...newInvoice() }));
          await withAudit(r.db, audit, { tables: invoices }).transaction((tx: Any) => upsert(tx, "inv_x", 120));
          expect(await race.other).toBe("done");
          expect(race.blocked).toBe(false);
          expect((await all()).map((e) => `${e.action} ${e.target?.id}`)).toEqual(["invoice.created inv_x"]);
        });

        it("records what an upsert changed in a row another transaction changed first", async ({ skip }) => {
          const r = await ready(skip);
          await withAudit(r.db, audit, { tables: invoices }).transaction(async (tx: Any) => {
            await tx.select().from(schema.invoices);
            await setCustomer();
            await upsert(tx, "inv_r", 120);
            await upsert(tx, "inv_r", 120);
          });
          expect((await all()).map((e) => e.changes)).toEqual([{ amount: { before: 100, after: 120 } }]);
        });

        it("records nothing for an update that changes nothing, whatever the transaction read before", async ({
          skip,
        }) => {
          const r = await ready(skip);
          await withAudit(r.db, audit, { tables: invoices }).transaction(async (tx: Any) => {
            await tx.select().from(schema.invoices);
            await setCustomer();
            await tx.update(schema.invoices).set({ customer: "Sara" }).where(byId);
            await tx.update(schema.invoices).set({ amount: 120 }).where(byId);
          });
          // The first update found the customer set already: not "Sara" changed back to "Abebe".
          expect((await all()).map((e) => e.changes)).toEqual([{ amount: { before: 100, after: 120 } }]);
        });

        it("records nothing for a foreign key that changes nothing", async ({ skip }) => {
          const r = await ready(skip);
          await tdb.truncate(Object.values(c));
          await raw.insert(c.teams).values([
            { id: "t1", code: "red", name: "Red" },
            { id: "t2", code: "blue", name: "Blue" },
          ]);
          await raw.insert(c.labels).values({ id: "l1", teamCode: "red" });
          const cdb = withAudit(r.db, audit, { tables: { teams: true, labels: true }, schema: c });
          await cdb.transaction(async (tx: Any) => {
            await tx.select().from(c.labels);
            await raw.update(c.labels).set({ teamCode: "blue" }).where(eq(c.labels.id, "l1"));
            await tx.update(c.teams).set({ code: "blue" }).where(eq(c.teams.id, "t2"));
          });
          expect(await all()).toEqual([]);
        });
      });

      it("locks the row a prepared update reads, outside a transaction", async ({ skip }) => {
        const r = await ready(skip);
        const prepared = withAudit(r.db, audit, { tables: invoices })
          .update(schema.invoices)
          .set({ amount: sql.placeholder("amount") })
          .where(eq(schema.invoices.id, sql.placeholder("id")))
          .prepare("opentrail_race_update");
        const race = r.arm("invoices", setCustomer);
        await prepared.execute({ amount: 120, id: "inv_r" });
        expect(await race.other).toBe("done");
        expect(race.blocked).toBe(true);
        expect((await all()).map((e) => e.changes)).toEqual([{ amount: { before: 100, after: 120 } }]);
      });

      it("opens no transaction of its own with transaction: false", async ({ skip }) => {
        const r = await ready(skip);
        const race = r.arm("invoices", setCustomer);
        await withAudit(r.db, audit, { tables: invoices, transaction: false })
          .update(schema.invoices)
          .set({ amount: 120 })
          .where(byId);
        // Nothing held the row: the other write went through between the read and the update.
        expect(race.blocked).toBe(false);
        expect((await all())[0]?.changes).toEqual({
          amount: { before: 100, after: 120 },
          customer: { before: "Abebe", after: "Sara" },
        });
      });
    });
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

  it("refuses a table or a field your schema doesn't have, which would never be recorded", async () => {
    const { default: Database } = await import("better-sqlite3");
    const { drizzle } = await import("drizzle-orm/better-sqlite3");
    const { sqliteTable, text } = await import("drizzle-orm/sqlite-core");
    const { drizzle: pgProxy } = await import("drizzle-orm/pg-proxy");
    const { pgSchema, pgTable, text: pgText } = await import("drizzle-orm/pg-core");
    const raw = drizzle({ client: new Database(":memory:") });
    const logger = { warn: vi.fn() };
    const audit = opentrail({ database: drizzleAdapter(raw), logger });
    const lineItems = sqliteTable("line_items", { id: text("id").primaryKey(), updatedAt: text("updated_at") });
    const schema = { lineItems, helper: () => 1 };
    const wrap = (tables: WithAuditOptions["tables"]) => withAudit(raw, audit, { tables, schema });
    expect(() => wrap({ line_items: { ignore: ["updatedAt"] } })).not.toThrow();
    // The name it has in code, as in Drizzle's own config, and a typo.
    expect(() => wrap({ lineItems: true })).toThrow(
      'withAudit found no table "lineItems" in your schema. Use its name in the database: "line_items".',
    );
    expect(() => wrap({ line_itms: true })).toThrow(/no table "line_itms" in your schema\. It has: "line_items"\./);
    expect(() => wrap({ line_items: { ignore: ["updated_at"] } })).toThrow(
      'Table "line_items" has no field "updated_at" to ignore. Use its key in the Drizzle table: "updatedAt".',
    );
    expect(() => wrap({ line_items: { ignore: ["updatdAt"] } })).toThrow(/no field "updatdAt".*"id", "updatedAt"/);
    // From drizzle(client, { schema }), without passing it again.
    const known = drizzle({ client: new Database(":memory:"), schema });
    expect(() => withAudit(known, audit, { tables: { lineItems: true } })).toThrow(/"line_items"/);
    // A name that two database schemas share says which one it means.
    const users = pgTable("users", { id: pgText("id").primaryKey() });
    const crmUsers = pgSchema("crm").table("users", { id: pgText("id").primaryKey() });
    const erpUsers = pgSchema("erp").table("users", { id: pgText("id").primaryKey() });
    const pg = pgProxy(async () => ({ rows: [] }));
    const wrapPg = (tables: Record<string, unknown>) =>
      withAudit(pg, audit, { tables: { users: true }, schema: tables });
    expect(() => wrapPg({ crmUsers })).not.toThrow();
    expect(() => wrapPg({ crmUsers, users })).not.toThrow();
    expect(() => wrapPg({ crmUsers, erpUsers })).toThrow(
      'There is more than one table "users": use "crm.users" or "erp.users".',
    );
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("line_items"));

    // Without the schema there is nothing to check the names with, until a write that looks like the one meant.
    const blind = withAudit(raw, audit, { tables: { lineItems: true } });
    raw.run(sql`create table line_items (id text primary key, updated_at text)`);
    await blind.insert(lineItems).values({ id: "1" });
    await blind.insert(lineItems).values({ id: "2" });
    const said = logger.warn.mock.calls.filter(([m]) => String(m).includes('"line_items"'));
    expect(said).toHaveLength(1);
    expect(said[0]?.[0]).toContain('records nothing for the table "line_items": `tables` has "lineItems"');
  });

  it("records a value object as its toJSON writes it, as Prisma's Decimal is", async () => {
    const target = testDatabases.find((t) => t.provider === "sqlite");
    if (!target) throw new Error("No SQLite database to test with.");
    const { customType, integer, sqliteTable } = await import("drizzle-orm/sqlite-core");
    // Like a Decimal.js amount or a Luxon date: its value isn't in its own properties.
    class Money {
      readonly #cents: number;
      constructor(cents: number) {
        this.#cents = cents;
      }
      get cents(): number {
        return this.#cents;
      }
      toJSON(): string {
        return (this.#cents / 100).toFixed(2);
      }
    }
    const money = customType<{ data: Money; driverData: number }>({
      dataType: () => "integer",
      toDriver: (m) => m.cents,
      fromDriver: (cents) => new Money(cents),
    });
    const payments = sqliteTable("payments", { id: integer("id").primaryKey(), amount: money("amount").notNull() });
    const tdb = await openDatabase(target);
    try {
      await tdb.createTables({ payments, events: auditTable("sqlite") });
      const audit = opentrail({ database: drizzleAdapter(tdb.db), logger: { warn: vi.fn() } });
      const db = withAudit(tdb.db, audit, { tables: { payments: true } });
      await db.insert(payments).values({ id: 1, amount: new Money(1250) });
      await db
        .update(payments)
        .set({ amount: new Money(1300) })
        .where(eq(payments.id, 1));
      const { events } = await audit.query({ limit: 10 });
      expect(events.reverse().map((e) => [e.action, e.changes])).toEqual([
        ["payment.created", { id: { before: null, after: 1 }, amount: { before: null, after: "12.50" } }],
        ["payment.updated", { amount: { before: "12.50", after: "13.00" } }],
      ]);
    } finally {
      await tdb.close();
    }
  });
});
