import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pluginTable } from "../../src/drizzle/fields";
import { drizzleAdapter } from "../../src/drizzle/index";
import { auditTable } from "../../src/drizzle/schema";
import { appendOnlyGuard } from "../../src/guard";
import { opentrail, opentrailSchema } from "../../src/index";
import { openDatabase, type TestDatabase, testDatabases } from "./setup/databases";

// biome-ignore lint/suspicious/noExplicitAny: works across Drizzle dialects.
type Any = any;

const open: TestDatabase[] = [];
afterAll(async () => {
  for (const d of open) await d.close();
});

const TABLE = "pd_event";
const CHECKPOINTS = "pd_checkpoint";
const KEYS = "pd_subject_key";
const PERSONAL_SECRET = "a-personal-data-secret-of-32-chars!";

for (const target of testDatabases) {
  const options = { checkpoints: { tableName: CHECKPOINTS }, personalData: { tableName: KEYS } };
  const schema = opentrailSchema(options);
  const events = auditTable(target.provider, TABLE, schema.fields);
  const checkpoints = pluginTable(target.provider, CHECKPOINTS, schema.tables[CHECKPOINTS] as never);
  const keys = pluginTable(target.provider, KEYS, schema.tables[KEYS] as never);
  const guardSql = appendOnlyGuard({
    provider: target.provider,
    tableName: TABLE,
    schema,
    checkpointTable: CHECKPOINTS,
  });
  let tdb: TestDatabase | undefined;

  // Opened once per file, in a hook with time for it: dropping and creating the tables takes MySQL
  // over 10 s, and a test that timed out while opening must not start a second open beside it.
  let opening: Promise<NonNullable<typeof tdb>> | undefined;
  const openOnce = () =>
    (opening ??= (async () => {
      const db = await openDatabase(target);
      open.push(db);
      return db;
    })());
  beforeAll(async () => {
    await openOnce();
  }, 120_000);
  const setup = async () => {
    tdb ??= await openOnce();
    await tdb.createTables({ events, checkpoints, keys });
    for (const statement of guardSql.split("--> statement-breakpoint")) await tdb.exec(statement);
    const make = (secret: string | string[] = PERSONAL_SECRET) =>
      opentrail({
        database: drizzleAdapter(tdb?.db, { tableName: TABLE }),
        secret,
        checkpoints: { tableName: CHECKPOINTS, delay: 0 },
        personalData: { tableName: KEYS, cacheTtl: 0 },
      });
    return { db: tdb.db, tdb, audit: make(), make };
  };

  const logFor = (audit: Any, id: string, name: string) =>
    audit.log({
      action: "user.updated",
      actor: { type: "user", id, name },
      target: { type: "user", id, name },
      context: { ip: "10.0.0.1", userAgent: "Firefox" },
      changes: { email: { before: `${id}@old.test`, after: `${id}@new.test` } },
      metadata: { note: "ünïcode ✓" },
    });

  describe(`personal data with Drizzle on ${target.name}`, () => {
    it("stores names locked, reads them back, and erases one person with verify still passing", async () => {
      const { db, audit, make } = await setup();
      await logFor(audit, "user_1", "Ada Lovelace");
      await logFor(audit, "user_2", "Alan Turing");
      const stored = JSON.stringify(await db.select().from(events));
      expect(stored).not.toContain("Ada Lovelace");
      expect(stored).not.toContain("10.0.0.1");
      expect(stored).not.toContain("user_1@old.test");
      expect(stored).toContain("user_1");
      expect((await db.select().from(keys)).length).toBe(2);

      const before = (await audit.query()).events;
      expect(before.map((e) => e.actor?.name).sort()).toEqual(["Ada Lovelace", "Alan Turing"]);
      await audit.checkpoint();
      expect(await audit.verify()).toMatchObject({ ok: true, events: 2 });

      const result = await make().erase("user_1", { reason: "Request 7" });
      expect(result.alreadyErased).toBe(false);
      const after = (await make().query()).events;
      const ada = after.find((e) => e.actor?.id === "user_1" && e.action === "user.updated") as Any;
      expect(ada.erased).toEqual(["actor", "target"]);
      expect(ada.actor.name).toBeUndefined();
      expect(ada.context?.ip).toBeUndefined();
      expect(ada.changes.email).toEqual({ before: "[ERASED]", after: "[ERASED]" });
      const alan = after.find((e) => e.actor?.id === "user_2") as Any;
      expect(alan.actor.name).toBe("Alan Turing");
      expect(after.some((e) => e.action === "personal_data.erased")).toBe(true);

      await audit.checkpoint();
      expect(await make().verify()).toMatchObject({ ok: true, events: 3 });
      expect((await make().erase("user_1")).alreadyErased).toBe(true);
    });

    it("rewraps every key with a new secret, so the old one can go", async () => {
      const { audit, make } = await setup();
      await logFor(audit, "user_1", "Ada Lovelace");
      await logFor(audit, "user_2", "Alan Turing");
      await make().erase("user_1");
      const NEW = "a-brand-new-secret-of-at-least-32-chars";
      expect(await make([NEW, PERSONAL_SECRET]).rewrapKeys()).toEqual({ checked: 1, rewrapped: 1 });
      const alan = (await make(NEW).query()).events.find((e) => e.actor?.id === "user_2");
      expect(alan?.actor?.name).toBe("Alan Turing");
      await expect(make(PERSONAL_SECRET).query()).rejects.toThrow(/None of the secrets opens the personal data key/);
    });

    it("writes the key and the event in one transaction", async ({ skip }) => {
      const { db, audit, tdb: t } = await setup();
      if (t.syncTransactions) skip();
      await db
        .transaction(async (tx: Any) => {
          await audit.log({ action: "user.updated", actor: { type: "user", id: "user_9", name: "Grace" } }, { tx });
          throw new Error("roll back");
        })
        .catch(() => {});
      expect(await db.select().from(events)).toEqual([]);
      expect(await db.select().from(keys)).toEqual([]);
      const logged = await db.transaction((tx: Any) =>
        audit.log({ action: "user.updated", actor: { type: "user", id: "user_9", name: "Grace" } }, { tx }),
      );
      expect(logged?.actor?.name).toBe("Grace");
      expect((await audit.query()).events[0]?.actor?.name).toBe("Grace");
    });
  });
}
