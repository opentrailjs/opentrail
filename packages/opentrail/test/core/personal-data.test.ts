import { describe, expect, it, vi } from "vitest";
import { defineActions } from "../../src/actions";
import { memoryAdapter } from "../../src/adapters/memory";
import { opentrail } from "../../src/opentrail";
import { hasEncryptedParts, keyIdFor } from "../../src/personal-data";
import { DEFAULT_KEY_TABLE, ERASED, subjectKeyTable } from "../../src/personal-data-config";
import type { OpentrailPlugin } from "../../src/plugin";
import { DEFAULT_HOLD_TABLE } from "../../src/retention-config";
import { opentrailSchema } from "../../src/schema";
import type { AuditEvent } from "../../src/types";

const SECRET = "a-personal-data-secret-of-32-chars!";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(opts: { cacheTtl?: number; encryptCopies?: boolean; retention?: boolean; sink?: OpentrailPlugin } = {}) {
  const database = memoryAdapter();
  const make = (secret: string | string[] = SECRET) =>
    opentrail({
      database,
      secret,
      checkpoints: { delay: 0 },
      personalData: {
        ...(opts.cacheTtl !== undefined ? { cacheTtl: opts.cacheTtl } : {}),
        ...(opts.encryptCopies ? { encryptCopies: true } : {}),
      },
      ...(opts.retention ? { retention: { keep: "365d" } } : {}),
      ...(opts.sink ? { plugins: [opts.sink] } : {}),
    });
  const audit = make();
  const keys = () => [...(database.tables.get(DEFAULT_KEY_TABLE)?.values() ?? [])];
  return { database, audit, make, keys };
}

/** Alice changes her own email from her browser. */
const aliceEvent = {
  action: "user.updated",
  actor: { type: "user" as const, id: "user_alice", name: "Alice Doe" },
  target: { type: "user", id: "user_alice", name: "Alice Doe" },
  changes: { email: { before: "alice@old.test", after: "alice@new.test" } },
  context: { ip: "203.0.113.9", userAgent: "Firefox", requestId: "req_1" },
  metadata: { phone: "+251 911 000 000" },
  organizationId: "org_1",
};

describe("personal data options", () => {
  it("adds the key table and checks the secret", () => {
    expect(opentrailSchema({ personalData: {} }).tables).toEqual({ [DEFAULT_KEY_TABLE]: subjectKeyTable() });
    expect(opentrailSchema({ personalData: { tableName: "pii_keys" } }).tables).toHaveProperty("pii_keys");
    const database = memoryAdapter();
    expect(() => opentrail({ database, secret: "short", personalData: {} })).toThrow(
      /secret must be at least 32 characters/,
    );
    expect(() => opentrail({ database, secret: SECRET, personalData: { cacheTtl: "soon" as never } })).toThrow(
      /cacheTtl/,
    );
  });

  it("says which option erase needs", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    await expect(audit.erase("user_1")).rejects.toThrow(/personalData option/);
  });
});

describe("per-person encryption", () => {
  it("stores names, IP, user agent, changes and metadata encrypted, and reads them back", async () => {
    const { audit, database, keys } = setup();
    const logged = await audit.log(aliceEvent);
    expect(logged).toMatchObject({
      actor: { name: "Alice Doe" },
      target: { name: "Alice Doe" },
      changes: aliceEvent.changes,
      context: { ip: "203.0.113.9", userAgent: "Firefox", requestId: "req_1" },
      metadata: aliceEvent.metadata,
    });
    expect(logged?.erased).toBeUndefined();

    const [row] = database.events;
    const text = JSON.stringify(row);
    for (const secret of ["Alice Doe", "alice@", "203.0.113.9", "Firefox", "+251"]) expect(text).not.toContain(secret);
    // Ids, the action, the organization and the request id stay readable.
    expect(row).toMatchObject({ actorId: "user_alice", targetId: "user_alice", organizationId: "org_1" });
    expect(row?.context).toMatchObject({ requestId: "req_1" });
    expect(Object.keys(row?.changes ?? {})).toEqual(["email"]);
    // One key for Alice, stored encrypted and under a hash of her id.
    expect(keys()).toHaveLength(1);
    expect(keys()[0]?.id).toBe(await keyIdFor("user_alice"));
    expect(JSON.stringify(keys())).not.toContain("user_alice");

    const [read] = (await audit.query()).events;
    expect(read).toEqual(logged);
    expect(await audit.get(logged?.id as string)).toEqual(logged);
  });

  it("leaves systems, API keys and non-person targets in plain text", async () => {
    const { audit, database, keys } = setup();
    await audit.log({
      action: "invoice.updated",
      actor: { type: "api_key", id: "key_1", name: "Billing job" },
      target: { type: "invoice", id: "inv_1", name: "INV-1" },
      changes: { amount: { before: 1, after: 2 } },
    });
    expect(database.events[0]).toMatchObject({ actorName: "Billing job", targetName: "INV-1" });
    expect(keys()).toHaveLength(0);
  });

  it("uses subjects to choose whose data each part is", async () => {
    const database = memoryAdapter();
    const audit = opentrail({
      database,
      secret: SECRET,
      personalData: {
        subjects: (e) => ({ target: e.target?.type === "customer" ? e.target.id : undefined }),
      },
    });
    await audit.log({
      action: "customer.updated",
      actor: { type: "user", id: "admin_1", name: "Bob Admin" },
      target: { type: "customer", id: "cus_1", name: "Carol Customer" },
    });
    expect(database.events[0]?.actorName).toBe("Bob Admin");
    expect(database.events[0]?.targetName).not.toContain("Carol");
    expect((await audit.query()).events[0]?.target?.name).toBe("Carol Customer");
  });

  it("makes one key per person, shared by every process", async () => {
    const { audit, make, keys } = setup({ cacheTtl: 0 });
    await Promise.all([
      audit.log(aliceEvent),
      make().log(aliceEvent),
      audit.logMany([aliceEvent, aliceEvent, { ...aliceEvent, actor: { type: "user", id: "user_bob", name: "Bob" } }]),
    ]);
    expect(keys()).toHaveLength(2);
    const events = (await make().query()).events;
    expect(events).toHaveLength(5);
    expect(events.every((e) => !e.erased && e.target?.name === "Alice Doe")).toBe(true);
  });

  it("refuses a value moved from one event to another", async () => {
    const { audit, database } = setup();
    const a = await audit.log(aliceEvent);
    const b = await audit.log({ ...aliceEvent, actor: { ...aliceEvent.actor, name: "Someone else" } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rows = database.events as unknown as Record<string, unknown>[];
    const rowA = rows.find((r) => r.id === a?.id) as Record<string, unknown>;
    const rowB = rows.find((r) => r.id === b?.id) as Record<string, unknown>;
    rowB.actorName = rowA.actorName;
    const read = await audit.get(b?.id as string);
    expect(read?.actor.name).toBeUndefined();
    expect(read?.erased).toEqual(["actor"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("can't be decrypted"));
    warn.mockRestore();
  });

  it("opens keys with any listed secret and fails loudly with none", async () => {
    const { audit, make } = setup({ cacheTtl: 0 });
    const logged = await audit.log(aliceEvent);
    const rotated = make(["a-brand-new-secret-of-at-least-32-chars", SECRET]);
    expect((await rotated.get(logged?.id as string))?.actor.name).toBe("Alice Doe");
    const wrong = make("the-wrong-secret-of-at-least-32-chars!");
    await expect(wrong.query()).rejects.toThrow(/None of the secrets opens the personal data key/);
  });

  it("rewraps every key with the first secret, so the old one can go", async () => {
    const { audit, make } = setup({ cacheTtl: 0 });
    const NEW = "a-brand-new-secret-of-at-least-32-chars";
    const logged = await audit.log(aliceEvent);
    // More keys than one page holds.
    for (let i = 0; i < 205; i++) {
      await audit.log({ action: "user.renamed", actor: { type: "user", id: `user_${i}`, name: `User ${i}` } });
    }
    await audit.erase("user_0");
    const rotating = make([NEW, SECRET]);
    expect(await rotating.rewrapKeys()).toEqual({ checked: 205, rewrapped: 205 });
    // Already done: nothing left to rewrap.
    expect(await rotating.rewrapKeys()).toEqual({ checked: 205, rewrapped: 0 });
    const rotated = make(NEW);
    expect((await rotated.get(logged?.id as string))?.actor.name).toBe("Alice Doe");
    expect((await rotated.query({ actor: { id: "user_204" } })).events[0]?.actor.name).toBe("User 204");
    await expect(make(SECRET).query()).rejects.toThrow(/None of the secrets opens the personal data key/);
  });

  it("needs personalData for rewrapKeys", async () => {
    await expect(opentrail({ database: memoryAdapter() }).rewrapKeys()).rejects.toThrow(
      /needs the personalData option/,
    );
  });

  it("keeps a name that only looks like ciphertext", async () => {
    const { audit, database } = setup();
    await audit.log({ action: "user.renamed", actor: { type: "user", id: "u", name: "ote1.hello" } });
    expect(hasEncryptedParts({ actor: { name: "ote1.hello" } } as AuditEvent)).toBe(false);
    expect((await audit.query()).events[0]?.actor.name).toBe("ote1.hello");
    expect(database.events[0]?.actorName).not.toBe("ote1.hello");
  });
});

describe("erase()", () => {
  it("forgets a person while ids, actions and verify() stay", async () => {
    const { audit, keys } = setup();
    await audit.log(aliceEvent);
    await audit.log({
      action: "invoice.paid",
      actor: { type: "user", id: "user_bob", name: "Bob" },
      target: { type: "invoice", id: "inv_1" },
    });
    await sleep(5);
    await audit.checkpoint();
    expect(await audit.verify()).toMatchObject({ ok: true, events: 2 });

    const result = await audit.erase("user_alice", { reason: "Deletion request 881" });
    expect(result).toMatchObject({ subjectId: "user_alice", alreadyErased: false });
    expect(await audit.erasedAt("user_alice")).toEqual(result.erasedAt);
    expect(await audit.erasedAt("user_bob")).toBeNull();
    expect(keys().find((k) => k.erasedAt)?.key).toBeNull();

    const events = (await audit.query()).events;
    const erased = events.find((e) => e.action === "user.updated");
    expect(erased).toMatchObject({
      actor: { type: "user", id: "user_alice" },
      target: { type: "user", id: "user_alice" },
      changes: { email: { before: ERASED, after: ERASED } },
      context: { requestId: "req_1" },
      organizationId: "org_1",
      erased: ["actor", "target"],
    });
    expect(erased?.actor.name).toBeUndefined();
    expect(erased?.target?.name).toBeUndefined();
    expect(erased?.metadata).toBeUndefined();
    expect(erased?.context?.ip).toBeUndefined();
    expect(events.find((e) => e.action === "invoice.paid")?.actor.name).toBe("Bob");

    // The erasure is logged, and the events it touched still verify.
    expect(events[0]).toMatchObject({
      action: "personal_data.erased",
      target: { type: "subject", id: "user_alice" },
      metadata: { reason: "Deletion request 881" },
    });
    await sleep(5);
    await audit.checkpoint();
    expect(await audit.verify()).toMatchObject({ ok: true, events: 3 });
  });

  it("is for good, in every process and for new events", async () => {
    const { audit, make, database } = setup({ cacheTtl: 0 });
    await audit.log(aliceEvent);
    const other = make();
    expect((await other.query()).events[0]?.actor.name).toBe("Alice Doe");
    await audit.erase("user_alice");
    expect((await other.query()).events.find((e) => e.action === "user.updated")?.erased).toEqual(["actor", "target"]);
    expect((await audit.erase("user_alice")).alreadyErased).toBe(true);

    // A new event about Alice is stored without her data at all.
    const later = await other.log(aliceEvent);
    expect(later?.erased).toEqual(["actor", "target"]);
    const row = database.events.find((e) => e.id === later?.id);
    expect(JSON.stringify(row)).not.toMatch(/Alice|alice@|203\.0\.113|Firefox|\+251/);
  });

  it("shows text shaped like an encrypted value as it was written", async () => {
    const { audit, database } = setup();
    const token = "ote1.AAAAAAAAAAAAAAAAAAAAAA.";
    // A document isn't a person, so its name is stored as it is. Someone picks a name that reads as erased.
    for (const name of [token, "ote1.~.plain", "ote1."]) {
      const event = await audit.log({
        action: "document.renamed",
        actor: { type: "agent", id: "bot", name },
        target: { type: "document", id: "doc_1", name },
        context: { userAgent: name },
        metadata: { $opentrail: name },
      });
      const read = await audit.get(event?.id as string);
      for (const e of [event, read]) {
        expect(e).toMatchObject({
          actor: { name },
          target: { name },
          context: { userAgent: name },
          metadata: { $opentrail: name },
        });
        expect(e?.erased).toBeUndefined();
      }
    }
    // Without the option, plain rows read as they are.
    expect(database.events).toHaveLength(3);
    await sleep(5);
    await audit.checkpoint();
    expect((await audit.verify()).ok).toBe(true);
  });

  it("can erase someone before they have a key", async () => {
    const { audit } = setup();
    await audit.erase("user_alice");
    expect((await audit.log(aliceEvent))?.erased).toEqual(["actor", "target"]);
  });

  it("keeps data a legal hold names, unless told to ignore holds", async () => {
    const { audit } = setup({ retention: true });
    await audit.log(aliceEvent);
    const hold = await audit.holds.place({ reason: "Case 2026-114", actor: { id: "user_alice" } });
    await expect(audit.erase("user_alice")).rejects.toMatchObject({ code: "LEGAL_HOLD" });
    expect((await audit.query({ action: "user.updated" })).events[0]?.erased).toBeUndefined();
    await audit.erase("user_alice", { ignoreHolds: true });
    expect((await audit.query({ action: "personal_data.erased" })).events[0]?.metadata).toEqual({ ignoredHolds: true });
    await audit.holds.release(hold.id);
  });

  it("keeps data a hold covers without naming the person: by organization, type or time", async () => {
    const { audit, database } = setup({ retention: true });
    await audit.log(aliceEvent);
    await audit.log({ ...aliceEvent, actor: { type: "user", id: "user_bob" }, organizationId: "org_2" });
    // A hold someone deleted from the table still counts.
    const gone = await audit.holds.place({ reason: "Gone case", actor: { id: "user_alice" } });
    (database.tables.get(DEFAULT_HOLD_TABLE) as Map<string, unknown>).delete(gone.id);
    await expect(audit.erase("user_alice")).rejects.toMatchObject({
      code: "LEGAL_HOLD",
      message: expect.stringContaining("is gone"),
    });
    await audit.holds.release(gone.id);

    const byOrg = await audit.holds.place({ reason: "Org audit", organizationId: "org_1" });
    await expect(audit.erase("user_alice")).rejects.toThrow(/Org audit/);
    await audit.holds.release(byOrg.id);

    // Bob's event in org_2 has Alice as its target, which a hold on Bob still covers.
    const onBob = await audit.holds.place({ reason: "Bob case", actor: { id: "user_bob" } });
    await expect(audit.erase("user_alice")).rejects.toMatchObject({ code: "LEGAL_HOLD" });
    await audit.holds.release(onBob.id);

    // So does one that covers what an agent did for Alice.
    await audit.log({
      action: "invoice.approved",
      organizationId: "org_4",
      actor: { type: "agent", id: "agent_1", name: "Alice's assistant", onBehalfOf: "user_alice" },
      target: { type: "invoice", id: "inv_1" },
    });
    for (const scope of [
      { organizationId: "org_4" },
      { actor: { id: "agent_1" } },
      { target: { type: "invoice", id: "inv_1" } },
    ]) {
      const hold = await audit.holds.place({ reason: "Agent case", ...scope });
      await expect(audit.erase("user_alice"), JSON.stringify(scope)).rejects.toThrow(/Agent case/);
      await audit.holds.release(hold.id);
    }

    // Holds that cover none of Alice's events don't stop the erasure.
    await audit.holds.place({ reason: "Other org", organizationId: "org_3" });
    await audit.holds.place({ reason: "Documents", target: { type: "document" } });
    await audit.holds.place({ reason: "Another agent", actor: { id: "agent_2" } });
    await audit.holds.place({ reason: "Old", to: new Date(Date.now() - 86_400_000) });
    await audit.holds.place({
      reason: "Someone else",
      actor: { id: "user_bob" },
      target: { type: "user", id: "user_carol" },
    });
    expect((await audit.erase("user_alice")).alreadyErased).toBe(false);
  });

  it("logs the erasure on a second call when the first failed to log it", async () => {
    const { audit, database } = setup();
    const insert = database.insert.bind(database);
    database.insert = async (events, opts) => {
      if (events.some((e) => e.action === "personal_data.erased")) throw new Error("database is down");
      return insert(events, opts);
    };
    // With onError: "warn", the key is emptied and the failed log only warns.
    expect((await audit.erase("user_alice", { reason: "GDPR" })).alreadyErased).toBe(false);
    expect((await audit.query({ action: "personal_data.erased" })).events).toHaveLength(0);
    database.insert = insert;
    const again = await audit.erase("user_alice", { reason: "GDPR" });
    expect(again.alreadyErased).toBe(true);
    const logged = (await audit.query({ action: "personal_data.erased" })).events;
    expect(logged).toHaveLength(1);
    expect(logged[0]?.metadata).toEqual({ reason: "GDPR", erasedAt: again.erasedAt.toISOString() });
    // Once it is logged, another call adds nothing.
    await audit.erase("user_alice");
    expect((await audit.query({ action: "personal_data.erased" })).events).toHaveLength(1);
  });

  it("keeps at most 10000 keys in memory", async () => {
    const { audit, database } = setup();
    let reads = 0;
    const original = database.getRow;
    if (!original) throw new Error("The memory adapter should have getRow.");
    const getRow = original.bind(database);
    database.getRow = async (...args) => {
      reads++;
      return getRow(...args);
    };
    await audit.log(aliceEvent);
    for (let i = 0; i < 10_000; i++) await audit.erase(`user_${i}`);
    reads = 0;
    await audit.query({ action: "user.updated" });
    // Alice's key was the least recently used, so it was dropped and is read again.
    expect(reads).toBe(1);
  });

  it("passes strictActions and refuses an empty id", async () => {
    const database = memoryAdapter();
    const audit = opentrail({
      database,
      actions: defineActions({ "user.updated": { target: "user" } }),
      strictActions: true,
      onError: "throw",
      secret: SECRET,
      personalData: {},
    });
    await audit.erase("user_alice");
    expect(database.events.map((e) => e.action)).toEqual(["personal_data.erased"]);
    await expect(audit.erase("")).rejects.toThrow(/id of the person/);
  });
});

describe("copies outside the table", () => {
  it("gives sinks readable events, or encrypted ones that erasure also reaches", async () => {
    for (const encryptCopies of [false, true]) {
      const sent: AuditEvent[] = [];
      const sink: OpentrailPlugin = { id: "collect", sink: { send: async (events) => void sent.push(...events) } };
      const { audit } = setup({ encryptCopies, sink });
      await audit.log(aliceEvent);
      await audit.deliver();
      expect(sent[0]?.actor.name === "Alice Doe").toBe(!encryptCopies);
      if (encryptCopies) {
        expect((await audit.decrypt(sent))[0]?.actor.name).toBe("Alice Doe");
        await audit.erase("user_alice");
        expect((await audit.decrypt(sent))[0]?.erased).toEqual(["actor", "target"]);
      }
    }
  });

  it("exports readable events", async () => {
    const { audit } = setup();
    await audit.log(aliceEvent);
    const text = await new Response(await audit.export({ format: "ndjson" })).text();
    expect(text).toContain("Alice Doe");
    expect(text).toContain("alice@new.test");
  });
});
