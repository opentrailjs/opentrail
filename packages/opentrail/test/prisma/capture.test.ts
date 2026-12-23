import { Prisma } from "@prisma/client/extension";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type AuditEvent, defineActions, opentrail } from "../../src/index";
import { opentrailExtension, prismaAdapter } from "../../src/prisma/index";
import { openDatabase, type TestDatabase, testDatabases } from "./setup/databases";

// biome-ignore lint/suspicious/noExplicitAny: the tests run the same code against three generated clients.
type Any = any;

for (const target of testDatabases) {
  describe(`opentrailExtension on ${target.name}`, () => {
    const provider = target.provider;
    let tdb: TestDatabase;
    let raw: Any;
    const warn = vi.fn();

    const makeAudit = (options: Record<string, unknown> = {}) =>
      opentrail({ database: prismaAdapter(raw), logger: { warn }, ...options });
    let audit: ReturnType<typeof makeAudit>;
    let db: Any;

    const all = async (): Promise<AuditEvent[]> => (await audit.query({ limit: 100 })).events.reverse();
    const extend = (a: typeof audit, options: Parameters<typeof opentrailExtension>[1]) =>
      raw.$extends(opentrailExtension(a, options));

    beforeAll(async () => {
      tdb = await openDatabase(target);
      raw = tdb.prisma;
    });
    afterAll(() => tdb.close());

    beforeEach(async () => {
      await tdb.truncate();
      warn.mockClear();
      audit = makeAudit();
      db = extend(audit, {
        models: {
          Invoice: { ignore: ["updatedAt"], name: (row) => row.number as string },
          product: true,
          LineItem: true,
          Customer: true,
        },
      });
    });

    const newInvoice = (over: Record<string, unknown> = {}) => ({
      number: "INV-001",
      customer: "Abebe",
      amount: 100,
      ...over,
    });

    it("records a model whose name starts with a lower case letter, as prisma db pull names them", async () => {
      const pulled = extend(audit, { models: { ledger_entries: true } });
      await pulled.ledger_entries.create({ data: { id: "le_1", amount: 5 } });
      await pulled.ledger_entries.update({ where: { id: "le_1" }, data: { amount: 7 } });
      const events = await all();
      expect(events.map((e) => e.action)).toEqual(["ledger_entries.created", "ledger_entries.updated"]);
      expect(events[1]?.target).toEqual({ type: "ledger_entries", id: "le_1" });
      expect(events[1]?.changes).toEqual({ amount: { before: 5, after: 7 } });
    });

    it("records a created row with its values, id and name", async () => {
      const created = await db.invoice.create({ data: newInvoice({ notes: { lines: [1, 2] }, price: "12.50" }) });
      const [event] = await all();
      expect(event?.action).toBe("invoice.created");
      expect(event?.actor).toEqual({ type: "system", id: "system" });
      expect(event?.target).toEqual({ type: "invoice", id: created.id, name: "INV-001" });
      expect(event?.changes).toEqual({
        id: { before: null, after: created.id },
        number: { before: null, after: "INV-001" },
        customer: { before: null, after: "Abebe" },
        amount: { before: null, after: 100 },
        status: { before: null, after: "draft" },
        notes: { before: null, after: { lines: [1, 2] } },
        price: { before: null, after: "12.5" },
      });
    });

    it("records an update with only the fields that changed", async () => {
      await raw.invoice.create({ data: { id: "inv_a", ...newInvoice() } });
      await db.invoice.update({ where: { id: "inv_a" }, data: { amount: 120, status: "sent" } });
      const [event] = await all();
      expect(event?.action).toBe("invoice.updated");
      expect(event?.target).toEqual({ type: "invoice", id: "inv_a", name: "INV-001" });
      expect(event?.changes).toEqual({
        amount: { before: 100, after: 120 },
        status: { before: "draft", after: "sent" },
      });
    });

    it("records nothing when an update changes nothing, or only ignored fields", async () => {
      await raw.invoice.create({ data: { id: "inv_a", ...newInvoice() } });
      await db.invoice.update({ where: { id: "inv_a" }, data: { amount: 100 } });
      await db.invoice.update({ where: { id: "inv_a" }, data: { updatedAt: new Date(Date.now() + 5000) } });
      await db.invoice.updateMany({ where: { id: "missing" }, data: { amount: 5 } });
      expect(await all()).toEqual([]);
    });

    it("lets Prisma's own error through when the row to update is missing", async () => {
      await expect(db.invoice.update({ where: { id: "missing" }, data: { amount: 1 } })).rejects.toThrow();
      expect(await all()).toEqual([]);
    });

    it("records a delete with the values the row had", async () => {
      await raw.invoice.create({ data: { id: "inv_a", ...newInvoice() } });
      await db.invoice.delete({ where: { id: "inv_a" } });
      const [event] = await all();
      expect(event?.action).toBe("invoice.deleted");
      expect(event?.changes?.amount).toEqual({ before: 100, after: null });
      expect(event?.changes?.updatedAt).toBeUndefined();
      expect(await raw.invoice.findMany()).toEqual([]);
    });

    it("finds a row by an enum whose values have other names in the database", async () => {
      const cdb = extend(audit, { models: { Ticket: true } });
      const bug = { board_kind: { board: "web", kind: "BUG" } };
      const inTransaction = (fn: (c: Any) => Promise<unknown>) => cdb.$transaction(fn);
      const alone = (fn: (c: Any) => Promise<unknown>) => fn(cdb);
      for (const run of [inTransaction, alone]) {
        await run((c) => c.ticket.create({ data: { board: "web", kind: "BUG", title: "a" } }));
        await run((c) => c.ticket.update({ where: { ...bug, state: "BUG" }, data: { title: "b" } }));
        await run((c) => c.ticket.updateMany({ where: { state: "BUG" }, data: { title: "c" } }));
        await run((c) =>
          c.ticket.upsert({
            where: bug,
            create: { board: "web", kind: "BUG", title: "x" },
            update: { state: "FEATURE" },
          }),
        );
        await run((c) => c.ticket.delete({ where: { ...bug, state: "FEATURE" } }));
        const events = (await all()).slice(-5);
        expect(events.map((e) => `${e.action} ${e.target?.id}`)).toEqual([
          "ticket.created web:BUG",
          "ticket.updated web:BUG",
          "ticket.updated web:BUG",
          "ticket.updated web:BUG",
          "ticket.deleted web:BUG",
        ]);
        expect(events[3]?.changes).toEqual({ state: { before: "BUG", after: "FEATURE" } });
      }
    });

    it("records a write whose row it can't read back, by its id", async () => {
      // As behind row-level security, or with reads that go to a replica that lags.
      const blind = raw.$extends({
        query: {
          team: { findMany: async () => [] },
        },
      });
      const cdb = blind.$extends(opentrailExtension(audit, { models: { Team: true } }));
      const team = { id: "t1", code: "red", name: "Red" };
      expect(await cdb.team.create({ data: team })).toEqual(team);
      await cdb.team.upsert({ where: { id: "t2" }, create: { ...team, id: "t2", code: "blue" }, update: {} });
      await cdb.team.update({ where: { id: "t1" }, data: { name: "Crimson" } });
      const events = await all();
      expect(events.map((e) => `${e.action} ${e.target?.id}`)).toEqual([
        "team.created t1",
        "team.created t2",
        "team.updated t1",
      ]);
      for (const event of events) {
        expect(event.changes).toBeUndefined();
        expect(event.metadata).toMatchObject({ model: "Team", reason: "the row couldn't be read back" });
      }
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("couldn't be read back"));
    });

    it("reads from the primary of a client with read replicas, which may lag behind", async () => {
      // As @prisma/extension-read-replicas works, with replicas that hold nothing yet.
      const reads: Record<string, Any> = { findMany: [], findFirst: null, findUnique: null, count: 0 };
      const readReplicas = Prisma.defineExtension((client: Any) =>
        client.$extends({
          client: { $primary: () => client },
          query: {
            $allOperations({ args, operation, query, __internalParams }: Any) {
              return !__internalParams.transaction && operation in reads ? reads[operation] : query(args);
            },
          },
        } as Any),
      );
      const spread = raw.$extends(readReplicas);
      expect(await spread.team.findMany()).toEqual([]);
      const own = makeAudit({ database: prismaAdapter(spread) });
      const options = { models: { Team: true as const } };
      const clients = [
        spread.$extends(opentrailExtension(own, options)),
        raw.$extends(opentrailExtension(own, options)).$extends(readReplicas),
      ];
      const actor = { type: "user" as const, id: "user_1", name: "Abebe" };
      for (const cdb of clients) {
        await tdb.truncate();
        await cdb.team.create({ data: { id: "t1", code: "red", name: "Red" } });
        await cdb.team.update({ where: { id: "t1" }, data: { name: "Crimson" } });
        // A repeated event is found by its key.
        const viewed = await own.log({ action: "team.viewed", actor, idempotencyKey: "view_1" });
        expect((await own.log({ action: "team.viewed", actor, idempotencyKey: "view_1" }))?.id).toBe(viewed?.id);
        expect((await own.get(viewed?.id as string))?.actor).toEqual(actor);
        const recorded = (await own.query({ limit: 100 })).events.reverse();
        expect(recorded.map((e) => [e.action, e.changes?.name])).toEqual([
          ["team.created", { before: null, after: "Red" }],
          ["team.updated", { before: "Red", after: "Crimson" }],
          ["team.viewed", undefined],
        ]);
      }
    });

    it("gives a relation read from a write what Prisma gives, and names the row written", async () => {
      await raw.team.createMany({
        data: [
          { id: "t1", code: "red", name: "Red" },
          { id: "t2", code: "blue", name: "Blue" },
        ],
      });
      const cdb = extend(audit, { models: { Member: true, Badge: true } });
      const red = { id: "t1", code: "red", name: "Red" };
      const write = (c: Any, id: string) => [
        () => c.member.create({ data: { id, teamId: "t1", name: "Sara" } }).team(),
        () => c.member.update({ where: { id }, data: { name: "Almaz" } }).team({ select: { code: true } }),
        () => c.member.update({ where: { id }, data: { name: "Abebe" } }).badges(),
        () => c.member.upsert({ where: { id }, create: { id, teamId: "t2", name: "x" }, update: { name: "y" } }).team(),
        () =>
          c.member.update({ where: { id }, data: { badges: { create: { id: `b_${id}`, label: "Lead" } } } }).badges(),
        () => c.badge.create({ data: { id: `c_${id}`, label: "New" } }).member(),
        () => c.member.delete({ where: { id } }).team().members(),
      ];
      const plain = [];
      for (const run of write(raw, "m1")) plain.push(await run());
      await raw.badge.deleteMany();
      expect(plain[0]).toEqual(red);
      const audited = [];
      for (const run of write(cdb, "m1")) audited.push(await run());
      expect(audited).toEqual(plain);
      expect((await all()).map((e) => `${e.action} ${e.target?.id}`)).toEqual([
        "member.created m1",
        "member.updated m1",
        "member.updated m1",
        "member.updated m1",
        "badge.created b_m1",
        "badge.created c_m1",
        "member.deleted m1",
        // Its key to the member is set to null.
        "badge.updated b_m1",
      ]);
    });

    describe("fields the client leaves out of every result", () => {
      let hiding: Any;
      let cdb: Any;
      beforeAll(() => {
        hiding = tdb.client({
          omit: { invoice: { apiToken: true, id: true }, badge: { label: true }, member: { id: true } },
        });
      });
      const captured = { Invoice: { ignore: ["updatedAt"] }, Member: true as const, Badge: true as const };
      const last = async () => (await all()).at(-1);

      it("records them, and leaves them out of the app's results", async () => {
        cdb = hiding.$extends(opentrailExtension(audit, { models: captured }));
        const created = await cdb.invoice.create({ data: { ...newInvoice(), id: "inv_h", apiToken: "one" } });
        expect(created).toMatchObject({ number: "INV-001" });
        expect(created).not.toHaveProperty("id");
        expect(created).not.toHaveProperty("apiToken");
        expect((await last())?.target?.id).toBe("inv_h");
        const where = { id: "inv_h" };
        const writes = [
          () => cdb.invoice.update({ where, data: { apiToken: "two" } }),
          () => cdb.invoice.updateMany({ data: { apiToken: "three" } }),
          () => cdb.invoice.upsert({ where, create: newInvoice(), update: { apiToken: "four" } }),
          () => cdb.$transaction((tx: Any) => tx.invoice.update({ where, data: { apiToken: "five" } })),
        ];
        for (const write of writes) {
          const before = (await all()).length;
          const result = await write();
          expect(result).not.toHaveProperty("id");
          expect(result).not.toHaveProperty("apiToken");
          const events = (await all()).slice(before);
          expect(events.map((e) => [e.action, e.target?.id, Object.keys(e.changes ?? {})])).toEqual([
            ["invoice.updated", "inv_h", ["apiToken"]],
          ]);
        }
        await cdb.invoice.delete({ where });
        expect(Object.keys((await last())?.changes ?? {})).toContain("apiToken");
      });

      it("records them in rows a nested write or a foreign key changes", async () => {
        cdb = hiding.$extends(opentrailExtension(audit, { models: captured }));
        await raw.team.create({ data: { id: "t1", code: "red", name: "Red" } });
        await raw.member.create({ data: { id: "m1", teamId: "t1", name: "Abebe" } });
        await raw.badge.create({ data: { id: "b1", memberId: "m1", label: "Lead" } });
        await cdb.member.update({
          where: { id: "m1" },
          data: { badges: { update: { where: { id: "b1" }, data: { label: "Captain" } } } },
        });
        expect(await last()).toMatchObject({
          action: "badge.updated",
          changes: { label: { before: "Lead", after: "Captain" } },
        });
        await cdb.team.delete({ where: { id: "t1" } });
        expect((await all()).slice(-2).map((e) => `${e.action} ${e.target?.id}`)).toEqual([
          "member.deleted m1",
          "badge.updated b1",
        ]);
      });
    });

    it("records one event per row for a bulk update and delete", async () => {
      await raw.invoice.createMany({
        data: [
          { id: "inv_a", ...newInvoice() },
          { id: "inv_b", ...newInvoice({ number: "INV-002" }) },
          { id: "inv_c", ...newInvoice({ number: "INV-003", customer: "Sara" }) },
        ],
      });
      const result = await db.invoice.updateMany({ where: { customer: "Abebe" }, data: { status: "void" } });
      expect(result).toEqual({ count: 2 });
      await db.invoice.deleteMany({ where: { id: { in: ["inv_a", "inv_c"] } } });
      const found = await all();
      expect(found.map((e) => `${e.action} ${e.target?.id}`).sort()).toEqual([
        "invoice.deleted inv_a",
        "invoice.deleted inv_c",
        "invoice.updated inv_a",
        "invoice.updated inv_b",
      ]);
    });

    it("records one summary event above maxRows", async () => {
      db = extend(audit, { models: { Invoice: true }, maxRows: 2 });
      await raw.invoice.createMany({
        data: [
          { id: "inv_a", ...newInvoice() },
          { id: "inv_b", ...newInvoice() },
          { id: "inv_c", ...newInvoice() },
        ],
      });
      await db.invoice.updateMany({ where: { customer: "Abebe" }, data: { status: "void" } });
      const [event, ...rest] = await all();
      expect(rest).toEqual([]);
      expect(event?.action).toBe("invoice.updated");
      expect(event?.target).toBeUndefined();
      expect(event?.changes).toBeUndefined();
      expect(event?.metadata).toMatchObject({ summary: true, table: "invoices", model: "Invoice", rows: 3 });
      expect(String(event?.metadata?.filter)).toContain("customer");
      expect(String(event?.metadata?.filter)).not.toContain("Abebe");
    });

    it("records a summary for createMany above maxRows", async () => {
      db = extend(audit, { models: { Invoice: true }, maxRows: 1 });
      await db.invoice.createMany({ data: [newInvoice({ id: "inv_a" }), newInvoice({ id: "inv_b" })] });
      const [event, ...rest] = await all();
      expect(rest).toEqual([]);
      expect(event?.metadata).toMatchObject({ summary: true, rows: 2, reason: "more than 1 rows" });
    });

    it("redacts secret fields", async () => {
      await db.invoice.create({ data: newInvoice({ apiToken: "tok_live_123" }) });
      const [event] = await all();
      expect(event?.changes?.apiToken).toEqual({ before: "[REDACTED]", after: "[REDACTED]" });
    });

    it("takes the actor and organization from the request context", async () => {
      await audit.withContext(
        { actor: { type: "user", id: "user_1", name: "Abebe" }, organizationId: "org_1" },
        async () => {
          await db.invoice.create({ data: newInvoice() });
        },
      );
      const [event] = await all();
      expect(event?.actor).toEqual({ type: "user", id: "user_1", name: "Abebe" });
      expect(event?.organizationId).toBe("org_1");
    });

    it("takes the context for a query the callback returns without awaiting it", async () => {
      await audit.withContext({ actor: { type: "user", id: "user_1" }, organizationId: "org_1" }, () =>
        db.invoice.create({ data: newInvoice() }),
      );
      const [event] = await all();
      expect(event?.actor).toEqual({ type: "user", id: "user_1" });
      expect(event?.organizationId).toBe("org_1");
    });

    it("leaves models that are not listed alone", async () => {
      await db.note.create({ data: { body: "hello" } });
      await db.note.updateMany({ data: { body: "bye" } });
      await db.note.deleteMany();
      expect(await all()).toEqual([]);
    });

    it("records rows of a model with a composite primary key", async () => {
      await db.lineItem.createMany({
        data: [
          { invoiceId: "inv_a", lineNo: 1, qty: 1 },
          { invoiceId: "inv_a", lineNo: 2, qty: 1 },
        ],
      });
      await db.lineItem.update({ where: { invoiceId_lineNo: { invoiceId: "inv_a", lineNo: 2 } }, data: { qty: 3 } });
      const found = await all();
      expect(found.map((e) => `${e.action} ${e.target?.id}`).sort()).toEqual([
        "line_item.created inv_a:1",
        "line_item.created inv_a:2",
        "line_item.updated inv_a:2",
      ]);
    });

    it("keeps composite ids apart when a part holds a colon", async () => {
      await db.lineItem.create({ data: { invoiceId: "inv:a", lineNo: 1, qty: 1 } });
      await db.lineItem.create({ data: { invoiceId: "inv\\b", lineNo: 2, qty: 1 } });
      expect((await all()).map((e) => e.target?.id)).toEqual(["inv\\:a:1", "inv\\\\b:2"]);
    });

    it("applies redact.tables rules listed under the table name", async () => {
      const strict = makeAudit({
        secret: "an-app-secret-of-at-least-32-chars!!",
        redact: { tables: { invoices: ["customer", { key: "amount", mode: "hash" }] } },
      });
      const strictDb = extend(strict, { models: { Invoice: true } });
      await strictDb.invoice.create({ data: newInvoice() });
      const [event] = (await strict.query({ limit: 10 })).events;
      expect(event?.target?.type).toBe("invoice");
      expect(event?.changes?.customer).toEqual({ before: "[REDACTED]", after: "[REDACTED]" });
      expect(event?.changes?.amount?.after).toMatch(/^hmac-sha256:/);
    });

    it("tells rows apart by a unique field when the model has no @id", async () => {
      await db.customer.create({ data: { email: "a@example.com", name: "Abebe" } });
      await db.customer.update({ where: { email: "a@example.com" }, data: { email: "b@example.com" } });
      const [created, updated] = await all();
      expect(created?.target?.id).toBe("a@example.com");
      expect(updated?.target?.id).toBe("b@example.com");
      expect(updated?.changes).toEqual({ email: { before: "a@example.com", after: "b@example.com" } });
    });

    it("gives the caller the same result as without Opentrail, select and omit included", async () => {
      const created = await db.invoice.create({ data: newInvoice(), select: { number: true } });
      expect(created).toEqual({ number: "INV-001" });
      const omitted = await db.invoice.update({
        where: { number: undefined, id: (await raw.invoice.findFirst()).id },
        data: { amount: 7 },
        omit: { id: true, notes: true },
      });
      expect(omitted.id).toBeUndefined();
      expect(omitted.amount).toBe(7);
      const counted = await db.invoice.deleteMany({ where: { amount: 7 } });
      expect(counted).toEqual({ count: 1 });
      expect((await all()).map((e) => e.action)).toEqual(["invoice.created", "invoice.updated", "invoice.deleted"]);
    });

    it("records auto-increment rows", async () => {
      const pen = await db.product.create({ data: { name: "Pen", price: 10 } });
      await db.product.createMany({ data: [{ name: "Ink", price: 5 }] });
      const [first, second] = await all();
      expect(first?.action).toBe("product.created");
      expect(first?.target?.id).toBe(String(pen.id));
      expect(second?.metadata).toMatchObject({ summary: true, rows: 1, reason: "inserted rows not identified" });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("createManyAndReturn"));
    });

    it.runIf(provider !== "mysql")("records each row of createManyAndReturn and updateManyAndReturn", async () => {
      const rows = await db.product.createManyAndReturn({
        data: [
          { name: "Pen", price: 10 },
          { name: "Ink", price: 5 },
        ],
        select: { name: true },
      });
      expect(rows.map((r: Any) => r.name).sort()).toEqual(["Ink", "Pen"]);
      expect(Object.keys(rows[0])).toEqual(["name"]);
      await db.product.updateManyAndReturn({ where: { name: "Pen" }, data: { price: 12 } });
      const found = await all();
      expect(found.map((e) => e.action)).toEqual(["product.created", "product.created", "product.updated"]);
      expect(found[2]?.changes).toEqual({ price: { before: 10, after: 12 } });
    });

    it("records an upsert as a create or an update", async () => {
      const upsert = (amount: number) =>
        db.invoice.upsert({
          where: { id: "inv_a" },
          create: { id: "inv_a", ...newInvoice({ amount }) },
          update: { amount },
        });
      await upsert(100);
      await upsert(150);
      await upsert(150);
      const found = await all();
      expect(found.map((e) => e.action)).toEqual(["invoice.created", "invoice.updated"]);
      expect(found[1]?.changes).toEqual({ amount: { before: 100, after: 150 } });
    });

    // Prisma has no skipDuplicates on SQLite.
    it.runIf(provider !== "sqlite")("skips rows that createMany skipped as duplicates", async () => {
      await raw.invoice.create({ data: { id: "inv_a", ...newInvoice() } });
      await db.invoice.createMany({
        data: [newInvoice({ id: "inv_a" }), newInvoice({ id: "inv_b" })],
        skipDuplicates: true,
      });
      expect((await all()).map((e) => `${e.action} ${e.target?.id}`)).toEqual(["invoice.created inv_b"]);
    });

    it.runIf(provider !== "sqlite")("records created rows whose key the database stores in another form", async () => {
      // Postgres writes a uuid in lower case; MySQL drops the trailing spaces of a CHAR.
      const given = (n: number) =>
        provider === "pg" ? `0198c2a4-0000-7000-8000-00000000000${n}`.toUpperCase() : `tk${n}  `;
      const stored = (n: number) => (provider === "pg" ? given(n).toLowerCase() : `tk${n}`);
      const tokens = extend(audit, { models: { Token: true } });
      await tokens.token.createMany({ data: [1, 2].map((n) => ({ id: given(n), label: `key ${n}` })) });
      expect((await all()).map((e) => `${e.action} ${e.target?.id}`)).toEqual([
        `token.created ${stored(1)}`,
        `token.created ${stored(2)}`,
      ]);
      // A row that was already there, given again in the other form, is skipped, not created.
      await tokens.token.createMany({
        data: [1, 3].map((n) => ({ id: given(n), label: `key ${n}` })),
        skipDuplicates: true,
      });
      expect((await all()).map((e) => e.target?.id)).toEqual([stored(1), stored(2), stored(3)]);
      expect(warn).not.toHaveBeenCalled();
    });

    describe("transactions", () => {
      it("commits the change and its event together", async () => {
        await db.$transaction(async (tx: Any) => {
          await tx.invoice.create({ data: { id: "inv_a", ...newInvoice() } });
          await tx.invoice.update({ where: { id: "inv_a" }, data: { amount: 300 } });
        });
        const found = await all();
        expect(found.map((e) => e.action)).toEqual(["invoice.created", "invoice.updated"]);
        expect(found[1]?.changes).toEqual({ amount: { before: 100, after: 300 } });
      });

      it("reads the old values inside the transaction", async () => {
        await raw.invoice.create({ data: { id: "inv_a", ...newInvoice() } });
        await db.$transaction(async (tx: Any) => {
          // Only this transaction can see the first change, so the second read must happen inside it.
          await tx.invoice.update({ where: { id: "inv_a" }, data: { amount: 200 } });
          await tx.invoice.update({ where: { id: "inv_a" }, data: { amount: 300 } });
        });
        const found = await all();
        expect(found.map((e) => e.changes?.amount)).toEqual([
          { before: 100, after: 200 },
          { before: 200, after: 300 },
        ]);
      });

      it("rolls back the event with the change", async () => {
        await db
          .$transaction(async (tx: Any) => {
            await tx.invoice.create({ data: { id: "inv_a", ...newInvoice() } });
            throw new Error("roll back");
          })
          .catch(() => {});
        expect(await raw.invoice.findMany()).toEqual([]);
        expect(await all()).toEqual([]);
      });

      it("rolls back the change when its event can't be written", async () => {
        const strict = makeAudit({
          actions: defineActions({ "product.created": { target: "product" } }),
          strictActions: true,
        });
        const strictDb = extend(strict, { models: { Invoice: true } });
        await expect(
          strictDb.$transaction(async (tx: Any) => {
            await tx.invoice.create({ data: newInvoice() });
          }),
        ).rejects.toThrow(/not declared/);
        expect(await raw.invoice.findMany()).toEqual([]);
      });

      it("rolls back an update or delete outside a transaction when its event can't be written", async () => {
        await raw.invoice.create({ data: { id: "inv_a", ...newInvoice() } });
        const strict = makeAudit({
          actions: defineActions({ "product.created": { target: "product" } }),
          strictActions: true,
        });
        const strictDb = extend(strict, { models: { Invoice: true } });
        await expect(strictDb.invoice.update({ where: { id: "inv_a" }, data: { amount: 999 } })).rejects.toThrow(
          /not declared/,
        );
        await expect(strictDb.invoice.delete({ where: { id: "inv_a" } })).rejects.toThrow(/not declared/);
        expect(await raw.invoice.findUnique({ where: { id: "inv_a" } })).toMatchObject({ amount: 100 });
        // Without its own transaction, the change stays and only the event is lost.
        const loose = extend(strict, { models: { Invoice: true }, transaction: false });
        await expect(loose.invoice.update({ where: { id: "inv_a" }, data: { amount: 999 } })).rejects.toThrow(
          /not declared/,
        );
        expect(await raw.invoice.findUnique({ where: { id: "inv_a" } })).toMatchObject({ amount: 999 });
      });

      it("captures writes in batch transactions, after they commit", async () => {
        await raw.invoice.create({ data: { id: "inv_a", ...newInvoice() } });
        await db.$transaction([
          db.invoice.update({ where: { id: "inv_a" }, data: { amount: 110 } }),
          db.invoice.create({ data: { id: "inv_b", ...newInvoice() } }),
          db.note.create({ data: { body: "not captured" } }),
        ]);
        const found = await all();
        expect(found.map((e) => `${e.action} ${e.target?.id}`).sort()).toEqual([
          "invoice.created inv_b",
          "invoice.updated inv_a",
        ]);
      });
    });

    it("keeps no create whose event can't be written, unless transaction is off", async () => {
      const down = makeAudit({
        database: {
          ...prismaAdapter(raw),
          insert: async () => {
            throw new Error("database down");
          },
        },
      });
      const downDb = extend(down, { models: { Invoice: true } });
      await expect(downDb.invoice.create({ data: newInvoice() })).rejects.toThrow(/Failed to write audit event/);
      await expect(downDb.invoice.createMany({ data: [newInvoice()] })).rejects.toThrow(/Failed to write audit event/);
      expect(await raw.invoice.findMany()).toEqual([]);
      const looseDb = extend(down, { models: { Invoice: true }, transaction: false });
      await looseDb.invoice.create({ data: newInvoice() });
      expect(await raw.invoice.findMany()).toHaveLength(1);
      expect(warn).toHaveBeenCalled();
    });

    it("keeps working alongside the app's other extensions", async () => {
      const withComputed = db.$extends({
        result: { invoice: { label: { needs: { number: true }, compute: (i: Any) => `#${i.number}` } } },
      });
      const created = await withComputed.invoice.create({ data: newInvoice() });
      expect(created.label).toBe("#INV-001");
      await withComputed.$transaction(async (tx: Any) => {
        await tx.invoice.update({ where: { id: created.id }, data: { amount: 101 } });
      });
      expect((await all()).map((e) => e.action)).toEqual(["invoice.created", "invoice.updated"]);
    });

    /** Teams with members, projects, tasks, badges and labels, tied by foreign keys. */
    const seedTeams = async () => {
      await raw.team.createMany({
        data: [
          { id: "t1", code: "red", name: "Red" },
          { id: "t2", code: "blue", name: "Blue" },
        ],
      });
      await raw.member.createMany({
        data: [
          { id: "m1", teamId: "t1", name: "Abebe" },
          { id: "m2", teamId: "t2", name: "Sara" },
        ],
      });
      await raw.project.create({ data: { id: "p1", teamId: "t1" } });
      await raw.task.create({ data: { id: "k1", projectId: "p1", title: "Plan" } });
      await raw.badge.createMany({
        data: [
          { id: "b1", memberId: "m1", label: "Lead" },
          { id: "b2", memberId: "m2", label: "New" },
        ],
      });
      await raw.label.create({ data: { id: "l1", teamCode: "red" } });
    };

    describe("foreign keys", () => {
      const captured = {
        Team: true,
        Member: true,
        Task: true,
        Badge: true,
        Label: true,
        Board: true,
        Card: true,
        Chair: true,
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

      beforeEach(async () => {
        cdb = extend(audit, { models: captured });
        await seedTeams();
      });

      it("records the rows a delete removes or changes through foreign keys", async () => {
        await cdb.team.delete({ where: { id: "t1" } });
        const events = await all();
        expect(events[0]?.action).toBe("team.deleted");
        // Members and labels by onDelete: Cascade, tasks through Project, which isn't captured,
        // and badges by the SetNull an optional relation gets. The other team's rows are left alone.
        expect(list(events).sort()).toEqual(deletedWithTeam);
        const by = (id: string) => events.find((e) => e.target?.id === id);
        expect(by("m1")?.changes?.name).toEqual({ before: "Abebe", after: null });
        expect(by("m1")?.metadata).toEqual({ cascadeFrom: "Team" });
        expect(by("k1")?.metadata).toEqual({ cascadeFrom: "Team" });
        expect(by("b1")?.changes).toEqual({ memberId: { before: "m1", after: null } });
      });

      it("records them for deleteMany, and when the model isn't captured", async () => {
        await cdb.project.deleteMany({ where: { id: "p1" } });
        let events = await all();
        expect(list(events)).toEqual(["task.deleted k1"]);
        expect(events[0]?.metadata).toEqual({ cascadeFrom: "Project" });
        await cdb.team.deleteMany({ where: { id: "t2" } });
        events = await all();
        expect(list(events).slice(1).sort()).toEqual(["badge.updated b2", "member.deleted m2", "team.deleted t2"]);
      });

      it("records rows an update changes through onUpdate: Cascade", async () => {
        await cdb.team.update({ where: { id: "t1" }, data: { code: "crimson" } });
        await cdb.team.updateMany({ where: { id: "t2" }, data: { code: "navy" } });
        const events = await all();
        expect(list(events)).toEqual(["team.updated t1", "label.updated l1", "team.updated t2"]);
        expect(events[1]?.changes).toEqual({ teamCode: { before: "red", after: "crimson" } });
        expect(events[1]?.metadata).toEqual({ cascadeFrom: "Team" });
      });

      /** A third team, whose code two chains of relations follow: its board and the board's card, its desk and the desk's chair. */
      const seedChains = async () => {
        await raw.team.create({ data: { id: "t3", code: "green", name: "Green" } });
        await raw.board.create({ data: { id: "g1", teamCode: "green" } });
        await raw.card.create({ data: { id: "c1", boardCode: "green" } });
        await raw.desk.create({ data: { id: "d1", teamCode: "green" } });
        await raw.chair.create({ data: { id: "h1", deskCode: "green" } });
      };

      it("follows onUpdate: Cascade more than one level down, through models it doesn't capture too", async () => {
        await seedChains();
        await cdb.team.update({ where: { id: "t3" }, data: { code: "olive" } });
        const events = await all();
        expect(events[0]?.action).toBe("team.updated");
        // The board and its card follow the code; so do the desk, which isn't captured, and its chair.
        expect(list(events).slice(1).sort()).toEqual(["board.updated g1", "card.updated c1", "chair.updated h1"]);
        const by = (id: string) => events.find((e) => e.target?.id === id);
        expect(by("c1")?.changes).toEqual({ boardCode: { before: "green", after: "olive" } });
        expect(by("c1")?.metadata).toEqual({ cascadeFrom: "Team" });
        expect(by("h1")?.changes).toEqual({ deskCode: { before: "green", after: "olive" } });
      });

      it("follows a row onDelete: SetNull changes to the relations that point at it", async () => {
        await seedChains();
        await cdb.team.delete({ where: { id: "t3" } });
        const events = await all();
        expect(events[0]?.action).toBe("team.deleted");
        // The desk loses the team's code, and its chair follows it to null.
        expect(list(events).slice(1).sort()).toEqual(["board.deleted g1", "card.deleted c1", "chair.updated h1"]);
        expect(events.find((e) => e.target?.id === "h1")?.changes).toEqual({
          deskCode: { before: "green", after: null },
        });
      });

      it("follows the relations an upsert's update sets off", async () => {
        await seedChains();
        await cdb.team.upsert({
          where: { id: "t3" },
          create: { id: "t3", code: "olive", name: "Green" },
          update: { code: "olive" },
        });
        const events = await all();
        expect(events[0]?.action).toBe("team.updated");
        expect(list(events).slice(1).sort()).toEqual(["board.updated g1", "card.updated c1", "chair.updated h1"]);
        const h1 = events.find((e) => e.target?.id === "h1");
        expect(h1?.changes).toEqual({ deskCode: { before: "green", after: "olive" } });
        expect(h1?.metadata).toEqual({ cascadeFrom: "Team" });
      });

      it("follows them from an upsert on a model it doesn't capture", async () => {
        await seedChains();
        await cdb.desk.upsert({ where: { id: "d1" }, create: { id: "d1" }, update: { teamCode: null } });
        const events = await all();
        expect(list(events)).toEqual(["chair.updated h1"]);
        expect(events[0]?.changes).toEqual({ deskCode: { before: "green", after: null } });
        expect(events[0]?.metadata).toEqual({ cascadeFrom: "Desk" });
      });

      it("records them in the transaction, and rolls them back with it", async () => {
        await expect(
          cdb.$transaction(async (tx: Any) => {
            await tx.team.delete({ where: { id: "t1" } });
            throw new Error("undo");
          }),
        ).rejects.toThrow("undo");
        expect(await all()).toEqual([]);
        expect(await raw.member.count()).toBe(2);
        await cdb.$transaction(async (tx: Any) => {
          await tx.team.delete({ where: { id: "t1" } });
        });
        expect(list(await all()).sort()).toEqual(deletedWithTeam);
      });

      it("records a summary for cascaded rows above maxRows", async () => {
        await raw.member.createMany({
          data: [
            { id: "m3", teamId: "t1", name: "Dawit" },
            { id: "m4", teamId: "t1", name: "Hana" },
          ],
        });
        cdb = extend(audit, { models: captured, maxRows: 2 });
        await cdb.team.delete({ where: { id: "t1" } });
        const events = await all();
        const members = events.filter((e) => e.action === "member.deleted");
        expect(members).toHaveLength(1);
        expect(members[0]?.metadata).toMatchObject({ summary: true, model: "Member", rows: 3, cascadeFrom: "Team" });
        // Badges hang off the members that were summed up, so they are summed up too.
        const badges = events.filter((e) => e.action === "badge.updated");
        expect(badges).toHaveLength(1);
        expect(badges[0]?.metadata).toMatchObject({ summary: true, model: "Badge", cascadeFrom: "Team" });
        expect(
          list(events)
            .filter((e) => !e.startsWith("member") && !e.startsWith("badge"))
            .sort(),
        ).toEqual(["label.deleted l1", "task.deleted k1", "team.deleted t1"]);
      });
    });

    describe("nested writes", () => {
      const captured = { Team: true, Member: true, Task: true, Badge: true, Label: true } as const;
      let ndb: Any;
      const list = (events: AuditEvent[]) => events.map((e) => `${e.action} ${e.target?.id ?? ""}`.trim());

      beforeEach(async () => {
        ndb = extend(audit, { models: captured });
        await seedTeams();
      });

      it("records the rows a nested create makes, from a captured model and from one that isn't", async () => {
        await ndb.team.create({
          data: {
            id: "t3",
            code: "green",
            name: "Green",
            members: { create: [{ id: "m5", name: "Hana", badges: { create: { id: "b5", label: "New" } } }] },
            projects: { create: { id: "p3", tasks: { create: [{ id: "k3", title: "Start" }] } } },
          },
        });
        // Project isn't captured: its nested tasks are.
        await ndb.project.create({
          data: { id: "p4", team: { connect: { id: "t1" } }, tasks: { create: { id: "k4", title: "Ship" } } },
        });
        // The relation from the side that holds the foreign key: Prisma makes the team first.
        await ndb.member.create({
          data: { id: "m8", name: "Sol", team: { create: { id: "t4", code: "gold", name: "Gold" } } },
        });
        const events = await all();
        expect(list(events)).toEqual([
          "team.created t3",
          "member.created m5",
          "badge.created b5",
          "task.created k3",
          "task.created k4",
          "member.created m8",
          "team.created t4",
        ]);
        expect(events[1]?.changes?.name).toEqual({ before: null, after: "Hana" });
        expect(events[2]?.changes?.memberId).toEqual({ before: null, after: "m5" });
      });

      it("records the rows a nested update changes, makes and deletes, and what their foreign keys change", async () => {
        await ndb.team.update({
          where: { id: "t1" },
          data: {
            name: "Red team",
            members: {
              update: { where: { id: "m1" }, data: { name: "Abebe K." } },
              create: { id: "m6", name: "Lulit" },
            },
          },
        });
        let events = await all();
        expect(list(events)).toEqual(["team.updated t1", "member.updated m1", "member.created m6"]);
        expect(events[1]?.changes).toEqual({ name: { before: "Abebe", after: "Abebe K." } });

        // Deleting a member sets its badges' member to null.
        await ndb.team.update({ where: { id: "t1" }, data: { members: { delete: { id: "m1" } } } });
        events = (await all()).slice(3);
        expect(list(events)).toEqual(["member.deleted m1", "badge.updated b1"]);
        expect(events[1]?.metadata).toEqual({ cascadeFrom: "Member" });

        // A new team code, set through the member, is copied to the team's labels.
        await ndb.member.update({ where: { id: "m6" }, data: { team: { update: { code: "ruby" } } } });
        events = (await all()).slice(5);
        expect(list(events)).toEqual(["team.updated t1", "label.updated l1"]);
        expect(events[1]?.changes).toEqual({ teamCode: { before: "red", after: "ruby" } });

        // An upsert that updates, and a delete of a project, which isn't captured, through the team.
        await ndb.team.upsert({
          where: { id: "t2" },
          create: { id: "t2", code: "blue", name: "Blue" },
          update: { members: { create: { id: "m7", name: "Kebede" } } },
        });
        await ndb.team.update({ where: { id: "t1" }, data: { projects: { delete: { id: "p1" } } } });
        events = (await all()).slice(7);
        expect(list(events)).toEqual(["member.created m7", "task.deleted k1"]);
        expect(events[1]?.metadata).toEqual({ cascadeFrom: "Project" });
      });

      it("records rows that connect, disconnect and set move, and a nested write from a model that isn't captured", async () => {
        await ndb.member.update({
          where: { id: "m2" },
          data: { badges: { connect: { id: "b1" }, disconnect: { id: "b2" } } },
        });
        let events = await all();
        expect(list(events).sort()).toEqual(["badge.updated b1", "badge.updated b2"]);
        const by = (id: string) => events.find((e) => e.target?.id === id);
        expect(by("b1")?.changes).toEqual({ memberId: { before: "m1", after: "m2" } });
        expect(by("b2")?.changes).toEqual({ memberId: { before: "m2", after: null } });

        await ndb.member.update({ where: { id: "m1" }, data: { badges: { set: [{ id: "b2" }] } } });
        events = (await all()).slice(2);
        expect(list(events)).toEqual(["badge.updated b2"]);
        expect(events[0]?.changes).toEqual({ memberId: { before: null, after: "m1" } });

        await ndb.project.update({
          where: { id: "p1" },
          data: { tasks: { update: { where: { id: "k1" }, data: { title: "Plan v2" } } } },
        });
        events = (await all()).slice(3);
        expect(list(events)).toEqual(["task.updated k1"]);
        expect(events[0]?.changes).toEqual({ title: { before: "Plan", after: "Plan v2" } });
      });

      it("records them in the transaction, and rolls them back with it", async () => {
        const write = (tx: Any) =>
          tx.team.update({ where: { id: "t2" }, data: { members: { create: { id: "m9", name: "Meron" } } } });
        await expect(
          ndb.$transaction(async (tx: Any) => {
            await write(tx);
            throw new Error("undo");
          }),
        ).rejects.toThrow("undo");
        expect(await all()).toEqual([]);
        await ndb.$transaction(async (tx: Any) => {
          await write(tx);
        });
        expect(list(await all())).toEqual(["member.created m9"]);
      });

      it("warns once, and still records the call's own rows, when it can't read the schema", async () => {
        const config = raw._engineConfig;
        const schema = config.inlineSchema;
        config.inlineSchema = undefined;
        try {
          ndb = extend(audit, { models: { Team: { id: ["id"] }, Member: { id: ["id"] } } });
        } finally {
          config.inlineSchema = schema;
        }
        // A create warns only for its nested writes.
        await ndb.team.create({
          data: { id: "t5", code: "gold", name: "Gold", members: { create: { id: "m9", name: "Meron" } } },
        });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("nor nested writes"));
        await ndb.team.delete({ where: { id: "t1" } });
        expect(list(await all())).toEqual(["team.created t5", "team.deleted t1"]);
        expect(warn).toHaveBeenCalledTimes(1);
      });

      it("records a summary for a nested write on more than maxRows related rows", async () => {
        await raw.member.createMany({
          data: [
            { id: "m3", teamId: "t1", name: "Dawit" },
            { id: "m4", teamId: "t1", name: "Hana" },
          ],
        });
        ndb = extend(audit, { models: captured, maxRows: 2 });
        await ndb.team.update({
          where: { id: "t1" },
          data: { members: { updateMany: { where: {}, data: { name: "Someone" } } } },
        });
        const events = await all();
        expect(list(events)).toEqual(["member.updated"]);
        expect(events[0]?.metadata).toMatchObject({ summary: true, model: "Member" });
      });
    });

    // SQLite and PGlite have one connection: no other transaction can write at the same time.
    describe.skipIf(/SQLite|PGlite/.test(target.name))("writes at the same time", () => {
      const READS = new Set(["findUnique", "findUniqueOrThrow", "findFirst", "findFirstOrThrow", "findMany"]);
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

      /**
       * A client under Opentrail's extension: right after Opentrail first reads `model`,
       * another connection runs `write`. `blocked` says whether that write had to wait.
       */
      const interleave = (model: string, write: () => Promise<unknown>) => {
        const state: { blocked?: boolean; other?: Promise<unknown> } = {};
        const client = raw.$extends({
          query: {
            $allModels: {
              async $allOperations({ model: m, operation, args, query }: Any) {
                const result = await query(args);
                if (m === model && READS.has(operation) && !state.other) {
                  state.other = write().then(
                    () => "done",
                    (error: unknown) => error,
                  );
                  state.blocked = (await Promise.race([state.other, sleep(400).then(() => "waiting")])) === "waiting";
                }
                return result;
              },
            },
          },
        });
        return {
          state,
          extend: (options: Parameters<typeof opentrailExtension>[1]) =>
            client.$extends(opentrailExtension(audit, options)),
        };
      };
      const invoices = { Invoice: { ignore: ["updatedAt"] } };
      const newInvoice = () => raw.invoice.create({ data: { number: "INV-7", customer: "Abebe", amount: 100 } });

      // Each case runs inside the app's interactive transaction, and outside one, where Opentrail opens its own.
      for (const inApp of [true, false]) {
        const where = inApp ? "in the app's transaction" : "outside a transaction";
        /** Runs `fn` on the client, or on a transaction of the app's. MySQL's REPEATABLE READ would keep reading the transaction's first snapshot. */
        const within = (cdb: Any, fn: (c: Any) => Promise<unknown>, readCommitted = false) =>
          inApp
            ? cdb.$transaction(
                fn,
                readCommitted && provider === "mysql" ? { isolationLevel: "ReadCommitted" } : undefined,
              )
            : fn(cdb);

        it(`locks the row an update reads, so another write waits (${where})`, async () => {
          const inv = await newInvoice();
          const race = interleave("Invoice", () =>
            raw.invoice.update({ where: { id: inv.id }, data: { customer: "Sara" } }),
          );
          await within(race.extend({ models: invoices }), (c) =>
            c.invoice.update({ where: { id: inv.id }, data: { amount: 120 } }),
          );
          expect(await race.state.other).toBe("done");
          expect(race.state.blocked).toBe(true);
          expect((await all()).map((e) => e.changes)).toEqual([{ amount: { before: 100, after: 120 } }]);
          expect(await raw.invoice.findUnique({ where: { id: inv.id } })).toMatchObject({
            customer: "Sara",
            amount: 120,
          });
        });

        it(`locks the row a delete reads (${where})`, async () => {
          const inv = await newInvoice();
          const race = interleave("Invoice", () =>
            raw.invoice.update({ where: { id: inv.id }, data: { customer: "Sara" } }),
          );
          await within(race.extend({ models: invoices }), (c) => c.invoice.delete({ where: { id: inv.id } }));
          // The other write waited for the delete. Then Postgres finds no row; on MySQL, Prisma had found
          // it before waiting and reports the update done, though it changed nothing.
          await race.state.other;
          expect(race.state.blocked).toBe(true);
          expect(await raw.invoice.findUnique({ where: { id: inv.id } })).toBeNull();
          expect((await all())[0]?.changes?.customer).toEqual({ before: "Abebe", after: null });
        });

        it(`reads the rows of an updateMany again once they are locked (${where})`, async () => {
          const inv = await newInvoice();
          // The other write lands between Opentrail's first read and its lock.
          const race = interleave("Invoice", () =>
            raw.invoice.update({ where: { id: inv.id }, data: { status: "sent" } }),
          );
          await within(
            race.extend({ models: invoices }),
            (c) => c.invoice.updateMany({ where: { customer: "Abebe" }, data: { amount: 120 } }),
            true,
          );
          expect(await race.state.other).toBe("done");
          expect((await all()).map((e) => e.changes)).toEqual([{ amount: { before: 100, after: 120 } }]);
        });

        it(`reads the rows of a nested write again once they are locked (${where})`, async () => {
          await seedTeams();
          const race = interleave("Badge", () => raw.badge.update({ where: { id: "b1" }, data: { label: "Chief" } }));
          await within(
            race.extend({ models: { Badge: true } }),
            (c) =>
              c.member.update({
                where: { id: "m1" },
                data: { badges: { update: { where: { id: "b1" }, data: { label: "Captain" } } } },
              }),
            true,
          );
          expect(await race.state.other).toBe("done");
          expect((await all()).map((e) => e.changes)).toEqual([{ label: { before: "Chief", after: "Captain" } }]);
        });

        it(`reads the rows a foreign key deletes again once they are locked (${where})`, async () => {
          await seedTeams();
          const race = interleave("Member", () =>
            raw.member.update({ where: { id: "m1" }, data: { name: "Abebe K." } }),
          );
          await within(
            race.extend({ models: { Team: true, Member: true } }),
            (c) => c.team.delete({ where: { id: "t1" } }),
            true,
          );
          expect(await race.state.other).toBe("done");
          const member = (await all()).find((e) => e.target?.id === "m1");
          expect(member?.changes?.name).toEqual({ before: "Abebe K.", after: null });
        });

        it(`locks the rows of a model it doesn't capture, so no row is added under them (${where})`, async () => {
          await seedTeams();
          const race = interleave("Task", () =>
            raw.task.create({ data: { id: "k9", projectId: "p1", title: "Late" } }),
          );
          await within(
            race.extend({ models: { Task: true } }),
            (c) => c.project.deleteMany({ where: { teamId: "t1" } }),
            true,
          );
          // The other insert waited for the project, then found it gone.
          expect(race.state.blocked).toBe(true);
          expect(await race.state.other).toBeInstanceOf(Error);
          expect((await all()).map((e) => `${e.action} ${e.target?.id}`)).toEqual(["task.deleted k1"]);
        });

        it(`records a summary for rows another transaction adds while an updateMany runs (${where})`, async () => {
          const inv = await newInvoice();
          const race = interleave("Invoice", () =>
            raw.invoice.create({ data: { number: "INV-8", customer: "Abebe", amount: 100 } }),
          );
          await within(
            race.extend({ models: invoices }),
            (c) => c.invoice.updateMany({ where: { customer: "Abebe" }, data: { amount: 120 } }),
            true,
          );
          expect(await race.state.other).toBe("done");
          // The update changed both rows, but Opentrail read only the first.
          expect((await raw.invoice.findMany()).map((row: Any) => row.amount)).toEqual([120, 120]);
          const events = await all();
          expect(events.map((e) => e.target?.id ?? "summary")).toEqual([inv.id, "summary"]);
          expect(events[1]?.metadata).toMatchObject({ summary: true, rows: 1 });
        });
      }

      // On MySQL, Prisma reads and then inserts, and the insert fails on the row that is there.
      it.skipIf(provider !== "pg")(
        "doesn't take a row another connection just added for one an upsert created",
        async () => {
          for (const inApp of [true, false]) {
            const id = `t_${inApp}`;
            const race = interleave("Team", () => raw.team.create({ data: { id, code: id, name: "Theirs" } }));
            const cdb = race.extend({ models: { Team: true } });
            const upsert = (c: Any) =>
              c.team.upsert({ where: { id }, create: { id, code: id, name: "Ours" }, update: { name: "Ours" } });
            await (inApp ? cdb.$transaction(upsert) : upsert(cdb));
            expect(await race.state.other).toBe("done");
            const [event] = (await all()).slice(-1);
            expect(`${event?.action} ${event?.target?.id}`).toBe(`team.updated ${id}`);
            expect(event?.changes).toBeUndefined();
            expect(event?.metadata?.reason).toMatch(/another transaction added/);
          }
        },
      );

      it.skipIf(provider !== "mysql")("doesn't deadlock transactions that upsert different new rows", async () => {
        const upsert = (c: Any, id: string) =>
          c.team.upsert({ where: { id }, create: { id, code: id, name: "New" }, update: { name: "Known" } });
        // MySQL's default REPEATABLE READ: a lock on a row that isn't there holds back every insert around it.
        const race = interleave("Team", () => raw.team.create({ data: { id: "t9", code: "t9", name: "Other" } }));
        await race.extend({ models: { Team: true } }).$transaction((tx: Any) => upsert(tx, "t8"));
        expect(await race.state.other).toBe("done");
        expect(race.state.blocked).toBe(false);
        expect((await all()).map((e) => `${e.action} ${e.target?.id}`)).toEqual(["team.created t8"]);
      });

      describe.skipIf(provider !== "pg")("rows that point at the row", () => {
        const teams = { Team: true, Member: true } as const;
        const addMember = (c: Any, id: string) => c.member.create({ data: { id, teamId: "t1", name: "Sara" } });

        it("doesn't deadlock two transactions that each add a row and then update its parent", async () => {
          await seedTeams();
          const cdb = extend(audit, { models: teams });
          let added = 0;
          let bothAdded = () => {};
          const both = new Promise<void>((resolve) => (bothAdded = resolve));
          const join = (id: string) =>
            cdb.$transaction(async (tx: Any) => {
              await addMember(tx, id);
              if (++added === 2) bothAdded();
              await both;
              await tx.team.update({ where: { id: "t1" }, data: { name: `Red, joined by ${id}` } });
            });
          await Promise.all([join("m8"), join("m9")]);
          expect((await all()).map((e) => `${e.action} ${e.target?.id}`).sort()).toEqual([
            "member.created m8",
            "member.created m9",
            "team.updated t1",
            "team.updated t1",
          ]);
        });

        it("lets another transaction add one while the row's name changes, and an upsert's", async () => {
          await seedTeams();
          const update = interleave("Team", () => addMember(raw, "m8"));
          await update.extend({ models: teams }).team.update({ where: { code: "red" }, data: { name: "Crimson" } });
          expect(update.state.blocked).toBe(false);
          const upsert = interleave("Team", () => addMember(raw, "m9"));
          await upsert.extend({ models: teams }).team.upsert({
            where: { id: "t1" },
            create: { id: "t1", code: "red", name: "Scarlet" },
            update: { name: "Scarlet" },
          });
          expect(upsert.state.blocked).toBe(false);
        });

        it("holds them back while the row's key changes or it is deleted", async () => {
          await seedTeams();
          const update = interleave("Team", () => addMember(raw, "m8"));
          await update.extend({ models: teams }).team.update({ where: { id: "t1" }, data: { code: "crimson" } });
          expect(await update.state.other).toBe("done");
          expect(update.state.blocked).toBe(true);
          const remove = interleave("Team", () => addMember(raw, "m9"));
          await remove.extend({ models: teams }).team.delete({ where: { id: "t1" } });
          expect(await remove.state.other).toBeInstanceOf(Error);
          expect(remove.state.blocked).toBe(true);
        });
      });

      it("opens no transaction of its own with transaction: false", async () => {
        const inv = await newInvoice();
        const race = interleave("Invoice", () =>
          raw.invoice.update({ where: { id: inv.id }, data: { customer: "Sara" } }),
        );
        await race
          .extend({ models: invoices, transaction: false })
          .invoice.update({ where: { id: inv.id }, data: { amount: 120 } });
        // Nothing held the row: the other write went through between the read and the update.
        expect(race.state.blocked).toBe(false);
        expect((await all())[0]?.changes).toEqual({
          amount: { before: 100, after: 120 },
          customer: { before: "Abebe", after: "Sara" },
        });
      });
    });
  });
}

describe("opentrailExtension options", () => {
  const target = testDatabases[0];
  if (!target) throw new Error("No test database");
  let tdb: TestDatabase;
  beforeAll(async () => {
    tdb = await openDatabase(target);
  });
  afterAll(() => tdb.close());

  it("refuses bad options", () => {
    const audit = opentrail({ database: prismaAdapter(tdb.prisma) });
    expect(() => opentrailExtension(audit, { models: {} })).toThrow(/at least one model/);
    expect(() => opentrailExtension(audit, { models: { Invoice: true }, maxRows: 0 })).toThrow(/maxRows/);
    expect(() => opentrailExtension(audit, { models: { Invoice: true }, transaction: { timeout: 0 } })).toThrow(
      /transaction.timeout/,
    );
    expect(() => opentrailExtension(audit, { models: { Invoice: true }, transaction: { maxWait: 1.5 } })).toThrow(
      /transaction.maxWait/,
    );
    expect(() =>
      tdb.prisma.$extends(opentrailExtension(audit, { models: { Invoice: { ignore: ["updated_at"] } } })),
    ).toThrow(/Model "Invoice" has no field "updated_at" to ignore\. It has: "id", /);
    expect(() => tdb.prisma.$extends(opentrailExtension(audit, { models: { Missing: true } }))).toThrow(
      /no model "Missing"/,
    );
    expect(() =>
      tdb.prisma.$extends(opentrailExtension(audit, { models: { Invoice: { target: "Bad Name" } } })),
    ).toThrow(/Invalid target/);
  });

  it("uses the target, id and name it is given", async () => {
    const audit = opentrail({ database: prismaAdapter(tdb.prisma) });
    const db = tdb.prisma.$extends(
      opentrailExtension(audit, {
        models: { Customer: { target: "client", id: ["email"], name: (r) => String(r.name) } },
      }),
    );
    await db.customer.create({ data: { email: "x@example.com", name: "Sara" } });
    const { events } = await audit.query({ limit: 10 });
    expect(events[0]?.action).toBe("client.created");
    expect(events[0]?.target).toEqual({ type: "client", id: "x@example.com", name: "Sara" });
  });
});
