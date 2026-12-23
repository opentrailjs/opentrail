import { describe, expect, it } from "vitest";
import type { AdapterRow } from "../../src/adapter";
import { memoryAdapter } from "../../src/adapters/memory";
import { canonicalJson, checkpointTable, DEFAULT_CHECKPOINT_TABLE, hashEvent } from "../../src/checkpoint";
import { OpentrailError } from "../../src/errors";
import { idTimestamp, minIdAt } from "../../src/id";
import { opentrail } from "../../src/opentrail";
import { definePlugin } from "../../src/plugin";
import { DEFAULT_RETENTION_TABLE } from "../../src/retention-config";
import { opentrailSchema } from "../../src/schema";
import { hmacKey } from "../../src/secret";
import { toStoredEvent } from "../../src/stored";
import type { StoredEvent } from "../../src/types";
import { idAt, oldEvents } from "./old-events";

const SECRET = "a-checkpoint-secret-of-at-least-32-chars";
const OTHER = "another-checkpoint-secret-32-chars-long!";

const region = definePlugin({
  id: "region",
  schema: { region: { type: "string" }, reviewedAt: { type: "date" } },
  hooks: { before: (event) => ({ ...event, fields: { region: "eu-west", ...event.fields } }) },
});

/** A new Ed25519 key pair, as base64 PKCS#8 and SPKI, the way `opentrail keygen` prints them. */
async function keyPair(): Promise<{ privateKey: string; publicKey: string }> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const b64 = async (format: "pkcs8" | "spki", key: CryptoKey) =>
    Buffer.from(await crypto.subtle.exportKey(format, key)).toString("base64");
  return { privateKey: await b64("pkcs8", pair.privateKey), publicKey: await b64("spki", pair.publicKey) };
}

/** The signature someone with only the secret can make. */
async function signWithSecret(hash: unknown): Promise<string> {
  const key = await hmacKey(SECRET, "checkpoints", ["sign"]);
  return Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(String(hash)))).toString(
    "base64url",
  );
}

function setup(options: { maxEvents?: number; secret?: string | string[]; delay?: number } = {}) {
  const database = memoryAdapter();
  const make = (secret: string | string[] = options.secret ?? SECRET) =>
    opentrail({
      database,
      plugins: [region],
      secret: secret,
      checkpoints: { delay: options.delay ?? 0, maxEvents: options.maxEvents },
    });
  const audit = make();
  const rows = () => database.events as unknown as AdapterRow[];
  const checkpointRows = () => database.tables.get(DEFAULT_CHECKPOINT_TABLE) as Map<string, Record<string, unknown>>;
  return { database, audit, make, rows, checkpointRows };
}

/** Logs `n` events and waits a moment, so they are older than a delay of 0. */
async function logEvents(audit: Pick<ReturnType<typeof setup>["audit"], "log">, n: number, from = 0) {
  for (let i = from; i < from + n; i++) {
    await audit.log({
      action: "invoice.updated",
      target: { type: "invoice", id: `inv_${i}` },
      changes: { amount: { before: i, after: i + 1 } },
      metadata: { nested: { b: 1, a: [1, 2, { z: true, y: null }] } },
    });
  }
  await new Promise((r) => setTimeout(r, 5));
}

describe("checkpoints", () => {
  it("adds the checkpoint table to the schema", () => {
    const schema = opentrailSchema({ checkpoints: {} });
    expect(schema.tables[DEFAULT_CHECKPOINT_TABLE]).toEqual(checkpointTable());
    expect(Object.keys(opentrailSchema({ checkpoints: { tableName: "proof" } }).tables)).toEqual(["proof"]);
    expect(opentrailSchema({}).tables).toEqual({});
  });

  it("covers the events in signed, linked checkpoints that verify", async () => {
    const { audit } = setup({ maxEvents: 4 });
    expect((await audit.verify()).ok).toBe(true);
    expect((await audit.verify()).head).toBeNull();

    await logEvents(audit, 10);
    const first = await audit.checkpoint();
    expect(first.created.map((c) => [c.seq, c.count])).toEqual([
      [1, 4],
      [2, 4],
      [3, 2],
    ]);
    const [c1, c2, c3] = first.created;
    expect(c1?.afterId).toBeNull();
    expect(c1?.previousHash).toBeNull();
    expect(c2?.afterId).toBe(c1?.toId);
    expect(c2?.previousHash).toBe(c1?.hash);
    expect(c3?.previousHash).toBe(c2?.hash);
    expect(first.head).toEqual(c3);

    // Nothing new: no checkpoint.
    expect((await audit.checkpoint()).created).toEqual([]);

    await logEvents(audit, 3, 10);
    const second = await audit.checkpoint();
    expect(second.created.map((c) => [c.seq, c.count, c.afterId])).toEqual([[4, 3, c3?.toId]]);

    const report = await audit.verify();
    expect(report).toMatchObject({ ok: true, checkpoints: 4, events: 13 });
    expect(report.head?.hash).toBe(second.head?.hash);
    expect(report.coveredUntil?.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("stops after maxCheckpoints and goes on from there next time", async () => {
    const { audit } = setup({ maxEvents: 2 });
    await logEvents(audit, 7);
    expect((await audit.checkpoint({ maxCheckpoints: 2 })).created).toHaveLength(2);
    expect((await audit.checkpoint()).created.map((c) => c.seq)).toEqual([3, 4]);
    expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 4, events: 7 });
  });

  it("leaves out events younger than the delay", async () => {
    const { audit } = setup({ delay: 60_000 });
    await logEvents(audit, 3);
    expect(await audit.checkpoint()).toEqual({ created: [], head: null });
  });

  it("doesn't touch the write path", async () => {
    const { audit, checkpointRows } = setup();
    await logEvents(audit, 3);
    expect(checkpointRows()).toBeUndefined();
    await audit.checkpoint();
    expect(checkpointRows().size).toBe(1);
  });

  it("names an event that was changed", async () => {
    const { audit, rows } = setup({ maxEvents: 3 });
    await logEvents(audit, 6);
    await audit.checkpoint();
    const target = rows()[4] as AdapterRow;
    (target.changes as Record<string, unknown>).amount = { before: 4, after: 500 };
    const report = await audit.verify();
    expect(report).toMatchObject({
      ok: false,
      checkpoints: 1,
      events: 3,
      problem: { kind: "changed", checkpoint: 2, eventId: target.id },
    });
    expect(report.problem?.message).toContain(target.id);
  });

  it("notices a change to a plugin column or the actor", async () => {
    const { audit, rows } = setup();
    await logEvents(audit, 2);
    await audit.checkpoint();
    (rows()[0] as AdapterRow).region = "us-east";
    expect((await audit.verify()).problem).toMatchObject({ kind: "changed", eventId: rows()[0]?.id });
    (rows()[0] as AdapterRow).region = "eu-west";
    expect((await audit.verify()).ok).toBe(true);
    (rows()[1] as AdapterRow).actorId = "someone-else";
    expect((await audit.verify()).problem).toMatchObject({ kind: "changed", eventId: rows()[1]?.id });
  });

  it("names the neighbours of a deleted event", async () => {
    const { audit, rows } = setup();
    await logEvents(audit, 5);
    await audit.checkpoint();
    const [before, , after] = rows().slice(1, 4) as AdapterRow[];
    rows().splice(2, 1);
    expect((await audit.verify()).problem).toMatchObject({
      kind: "deleted",
      checkpoint: 1,
      after: before?.id,
      before: after?.id,
    });
  });

  it("notices the last event of a checkpoint was deleted", async () => {
    const { audit, rows } = setup({ maxEvents: 2 });
    await logEvents(audit, 4);
    await audit.checkpoint();
    rows().splice(1, 1);
    expect((await audit.verify()).problem).toMatchObject({ kind: "deleted", checkpoint: 1, after: rows()[0]?.id });
  });

  it("names an event added inside a covered range", async () => {
    const { audit, rows } = setup();
    await logEvents(audit, 3);
    await audit.checkpoint();
    // An id from long before the checkpoint can't be a late commit.
    const at = Date.now() - 2 * 3_600_000;
    const forged = { ...structuredClone(rows()[0] as AdapterRow), id: idAt(at), occurredAt: new Date(at) };
    rows().unshift(forged);
    expect((await audit.verify()).problem).toMatchObject({ kind: "added", checkpoint: 1, eventId: forged.id });
  });

  it("names an event that committed after its checkpoint as late, and still fails", async () => {
    const { audit, rows } = setup();
    await logEvents(audit, 3);
    await audit.checkpoint();
    const first = rows()[0] as AdapterRow;
    // A transaction that began before the checkpoint commits now, with an id inside its range.
    const late = { ...structuredClone(first), id: minIdAt(idTimestamp(first.id)), targetId: "inv_late" };
    rows().push(late);
    rows().sort((a, b) => (a.id < b.id ? -1 : 1));
    const report = await audit.verify();
    expect(report.ok).toBe(false);
    expect(report.problem).toMatchObject({ kind: "late", checkpoint: 1, eventId: late.id });
    expect(report.problem?.message).toMatch(/checkpoints\.delay/);
    // A late event next to a change is still reported as the change.
    (rows().find((r) => r.id !== late.id) as AdapterRow).action = "invoice.deleted";
    expect((await audit.verify()).problem?.kind).not.toBe("late");
  });

  describe("an event whose time isn't the one in its id", () => {
    const DAYS_90 = 90 * 86_400_000;
    /** Written by a role that may only insert: a new id, so it sorts among today's events, and an old date. */
    const backdate = (row: AdapterRow): AdapterRow => ({
      ...structuredClone(row),
      action: "user.role_changed",
      occurredAt: new Date(Number(row.occurredAt) - DAYS_90),
    });
    const insert = (rows: AdapterRow[], row: AdapterRow) => {
      rows.push(row);
      rows.sort((a, b) => (a.id < b.id ? -1 : 1));
    };

    it("is named when it was added to a covered range", async () => {
      const { audit, rows } = setup();
      await logEvents(audit, 3);
      await audit.checkpoint();
      const first = rows()[0] as AdapterRow;
      const forged = { ...backdate(first), id: minIdAt(idTimestamp(first.id)) };
      insert(rows(), forged);
      const { ok, problem } = await audit.verify();
      expect(ok).toBe(false);
      expect(problem).toMatchObject({ kind: "misdated", checkpoint: 1, eventId: forged.id });
      expect(problem?.message).toMatch(/isn't the time in its id/);
      // Nobody can take it in by mistake as a transaction that committed late.
      await expect(audit.acceptLate({ events: [forged.id], reason: "x" })).rejects.toThrow(/isn't the time in its id/);
      // A change next to it is still reported as the change.
      (rows().find((r) => r.id !== forged.id) as AdapterRow).action = "invoice.deleted";
      expect((await audit.verify()).problem?.kind).toBe("changed");
    });

    it("isn't signed by the next checkpoint, and verify passes again once it's removed", async () => {
      const { audit, rows } = setup({ maxEvents: 3 });
      await logEvents(audit, 2);
      // More of them than fit in one checkpoint, so skipping them can't stop checkpoints either.
      const forged = Array.from({ length: 7 }, (_, i) => {
        const last = rows()[1] as AdapterRow;
        return { ...backdate(last), id: `${last.id.slice(0, -1)}${i}` };
      }).filter((r) => r.id !== rows()[1]?.id);
      for (const row of forged) insert(rows(), row);
      await logEvents(audit, 2, 10);
      const { created } = await audit.checkpoint();
      expect(created.reduce((n, c) => n + c.count, 0)).toBe(4);
      const { problem } = await audit.verify();
      expect(problem).toMatchObject({ kind: "misdated" });
      expect(forged.map((r) => r.id)).toContain((problem as { eventId: string }).eventId);

      const ids = new Set(forged.map((r) => r.id));
      for (let i = rows().length - 1; i >= 0; i--) if (ids.has((rows()[i] as AdapterRow).id)) rows().splice(i, 1);
      expect(await audit.verify()).toMatchObject({ ok: true, events: 4 });
    });
  });

  describe("accepting a late event", () => {
    /** Three events in checkpoint 1, then one that commits into its range. */
    async function withLate(options: Parameters<typeof setup>[0] = {}) {
      const s = setup(options);
      await logEvents(s.audit, 3);
      await s.audit.checkpoint();
      const first = s.rows()[0] as AdapterRow;
      const late = { ...structuredClone(first), id: minIdAt(idTimestamp(first.id)), targetId: "inv_late" };
      s.rows().push(late);
      s.rows().sort((a, b) => (a.id < b.id ? -1 : 1));
      return { ...s, late };
    }

    it("signs a revision of the range, after which verify passes and guards the event", async () => {
      const { audit, rows, late } = await withLate();
      expect((await audit.verify()).problem?.kind).toBe("late");
      const accepted = await audit.acceptLate({ events: [late.id], reason: "A long import transaction" });
      expect(accepted.revisions).toEqual([{ checkpoint: 1, events: [late.id], hash: expect.any(String) }]);
      expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 1, events: 4, accepted: 1 });
      // Accepted, the event is covered like any other.
      (rows().find((r) => r.id === late.id) as AdapterRow).action = "invoice.deleted";
      expect((await audit.verify()).problem).toMatchObject({ kind: "changed", checkpoint: 1, eventId: late.id });
    });

    it("keeps checkpoints going after the newest one is revised", async () => {
      const { audit, late } = await withLate();
      await audit.acceptLate({ events: [late.id], reason: "A long import transaction" });
      await logEvents(audit, 2, 10);
      const { created } = await audit.checkpoint();
      expect(created.map((c) => c.seq)).toEqual([2]);
      // The late event, and the event that says it was accepted.
      expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 2, events: 7, accepted: 1 });
    });

    it("logs who accepted it and why, so deleting the event and its revision shows", async () => {
      const { audit, rows, checkpointRows, late } = await withLate();
      await audit.withContext({ actor: { type: "user", id: "user_ops" } }, () =>
        audit.acceptLate({ events: [late.id], reason: "A long import transaction" }),
      );
      const [event] = (await audit.query({ action: "audit_log.late_accepted" })).events;
      expect(event).toMatchObject({
        actor: { id: "user_ops" },
        target: { type: "checkpoint", id: "1" },
        metadata: { events: [late.id], reason: "A long import transaction" },
      });
      await new Promise((r) => setTimeout(r, 5));
      await audit.checkpoint();
      expect((await audit.verify()).ok).toBe(true);
      // Someone removes the late event and the revision that covers it: checkpoint 1 matches again.
      rows().splice(
        rows().findIndex((r) => r.id === late.id),
        1,
      );
      checkpointRows().delete("000000000001.000001");
      const { ok, problem } = await audit.verify();
      expect(ok).toBe(false);
      expect(problem).toMatchObject({ kind: "checkpoint", checkpoint: 1 });
      expect(problem?.message).toContain(late.id);
    });

    it("refuses what isn't late, and names what else is wrong", async () => {
      const { audit, rows, late } = await withLate();
      const covered = rows().find((r) => r.id !== late.id) as AdapterRow;
      const fail = (input: Parameters<typeof audit.acceptLate>[0]) => audit.acceptLate(input);
      await expect(fail({ events: [late.id], reason: " " })).rejects.toThrow(/reason/);
      await expect(fail({ events: [], reason: "x" })).rejects.toThrow(/at least one event/);
      await expect(fail({ events: [covered.id], reason: "x" })).rejects.toThrow(/already covered by checkpoint 1/);
      await logEvents(audit, 1, 10);
      const newest = rows()[rows().length - 1] as AdapterRow;
      await expect(fail({ events: [newest.id], reason: "x" })).rejects.toThrow(/isn't covered by a checkpoint yet/);
      // A second late event in the same range has to be accepted with it.
      // Just after the first late event, so it is inside the range however fast the events were logged.
      const other = { ...structuredClone(late), id: `${late.id.slice(0, -1)}1`, targetId: "inv_other" };
      rows().push(other);
      rows().sort((a, b) => (a.id < b.id ? -1 : 1));
      await expect(fail({ events: [late.id], reason: "x" })).rejects.toThrow(other.id);
      // Nothing is accepted when another event of the range changed.
      covered.action = "invoice.deleted";
      await expect(fail({ events: [late.id, other.id], reason: "x" })).rejects.toThrow(/changed/);
      expect((await audit.verify()).accepted).toBe(0);
    });

    it("fails verify when a revision is changed or signed with another secret", async () => {
      const { audit, make, checkpointRows, late } = await withLate();
      await audit.acceptLate({ events: [late.id], reason: "A long import transaction" });
      const revision = checkpointRows().get("000000000001.000001") as Record<string, unknown>;
      expect(revision).toBeDefined();
      const original = structuredClone(revision);
      (revision.digests as { reason: string }).reason = "nothing to see";
      expect((await audit.verify()).problem).toMatchObject({ kind: "checkpoint", checkpoint: 1 });
      Object.assign(revision, original);
      expect((await audit.verify()).ok).toBe(true);
      expect((await make(OTHER).verify()).problem).toMatchObject({ kind: "checkpoint", checkpoint: 1 });
      // Without the revision, the event is late again.
      checkpointRows().delete("000000000001.000001");
      expect((await audit.verify()).problem).toMatchObject({ kind: "late", eventId: late.id });
    });
  });

  it("waits five minutes by default before covering events", async () => {
    const database = memoryAdapter();
    const audit = opentrail({ database, secret: SECRET, checkpoints: {} });
    const minutesAgo = (minutes: number) => {
      const at = Date.now() - minutes * 60_000;
      return toStoredEvent({
        id: idAt(at),
        occurredAt: new Date(at),
        action: "a.b",
        outcome: "success",
        actor: { type: "user", id: "u" },
        schemaVersion: 1,
      });
    };
    await database.insert([minutesAgo(4), minutesAgo(6)]);
    expect((await audit.checkpoint()).created.map((c) => c.count)).toEqual([1]);
  });

  it("notices a checkpoint that was changed, removed or not signed with the secret", async () => {
    const { audit, checkpointRows } = setup({ maxEvents: 2 });
    await logEvents(audit, 6);
    await audit.checkpoint();
    const rows = checkpointRows();
    const second = rows.get("000000000002") as Record<string, unknown>;
    const saved = structuredClone(second);

    second.count = 3;
    expect((await audit.verify()).problem).toMatchObject({ kind: "checkpoint", checkpoint: 2 });
    expect((await audit.verify()).problem?.message).toContain("was changed");

    Object.assign(second, saved);
    expect((await audit.verify()).ok).toBe(true);

    rows.delete("000000000001");
    expect((await audit.verify()).problem).toMatchObject({ kind: "checkpoint", checkpoint: 1 });
    expect((await audit.verify()).problem?.message).toContain("missing");
  });

  it("refuses checkpoints made with another secret, and accepts a rotated one", async () => {
    const { audit, make } = setup();
    await logEvents(audit, 3);
    await audit.checkpoint();
    expect((await make(OTHER).verify()).problem).toMatchObject({ kind: "checkpoint", checkpoint: 1 });
    expect((await make(OTHER).verify()).problem?.message).toContain("signed");
    expect((await make([OTHER, SECRET]).verify()).ok).toBe(true);
  });

  describe("signed with an Ed25519 key pair", () => {
    const withKeys = (
      database: ReturnType<typeof memoryAdapter>,
      {
        secret,
        ...checkpoints
      }: { secret?: string; privateKey?: string; publicKey?: string | string[]; secretUntil?: string },
    ) => opentrail({ database, secret, plugins: [region], checkpoints: { delay: 0, maxEvents: 2, ...checkpoints } });

    it("refuses a key that isn't set, instead of signing with the secret", () => {
      const unset: string | undefined = undefined;
      const options = { database: memoryAdapter(), secret: SECRET };
      expect(() => opentrail({ ...options, checkpoints: { privateKey: unset } })).toThrow(/privateKey isn't set/);
      expect(() => opentrail({ ...options, checkpoints: { publicKey: unset } })).toThrow(/publicKey isn't set/);
      expect(() => opentrail({ ...options, checkpoints: {} })).not.toThrow();
    });

    it("signs with the private key, and verifies with the public key alone", async () => {
      const { privateKey, publicKey } = await keyPair();
      const database = memoryAdapter();
      const app = withKeys(database, { privateKey });
      await logEvents(app, 3);
      expect((await app.checkpoint()).created).toHaveLength(2);
      const stored = [...(database.tables.get(DEFAULT_CHECKPOINT_TABLE)?.values() ?? [])];
      expect(stored.map((r) => r.signature)).toEqual([
        expect.stringMatching(/^ed25519:[A-Za-z0-9_-]{86}$/),
        expect.stringMatching(/^ed25519:[A-Za-z0-9_-]{86}$/),
      ]);
      expect(await app.verify()).toMatchObject({ ok: true, checkpoints: 2, events: 3 });

      // An auditor checks the log, and can't sign a checkpoint.
      const auditor = withKeys(database, {
        publicKey: `-----BEGIN PUBLIC KEY-----\n${publicKey}\n-----END PUBLIC KEY-----\n`,
      });
      expect(await auditor.verify()).toMatchObject({ ok: true, checkpoints: 2, events: 3 });
      await logEvents(app, 1, 3);
      await expect(auditor.checkpoint()).rejects.toThrow(/can only verify/);
    });

    it("refuses checkpoints signed with another key", async () => {
      const ours = await keyPair();
      const theirs = await keyPair();
      const database = memoryAdapter();
      await logEvents(withKeys(database, { privateKey: theirs.privateKey }), 2);
      await withKeys(database, { privateKey: theirs.privateKey }).checkpoint();
      const result = await withKeys(database, { publicKey: ours.publicKey }).verify();
      expect(result.problem).toMatchObject({ kind: "checkpoint", checkpoint: 1 });
      expect(result.problem?.message).toContain("wasn't signed with any of the checkpoint keys");
      // A rotated list accepts both.
      expect((await withKeys(database, { publicKey: [ours.publicKey, theirs.publicKey] }).verify()).ok).toBe(true);
    });

    it("moves from a secret to a key pair, with the hash of the last checkpoint the secret signed", async () => {
      const { privateKey, publicKey } = await keyPair();
      const database = memoryAdapter();
      await logEvents(withKeys(database, { secret: SECRET }), 2);
      const secretUntil = (await withKeys(database, { secret: SECRET }).checkpoint()).head?.hash as string;
      const both = withKeys(database, { secret: SECRET, privateKey, secretUntil });
      expect(await both.verify()).toMatchObject({ ok: true, checkpoints: 1 });
      await logEvents(both, 2, 2);
      await both.checkpoint();
      const stored = [...(database.tables.get(DEFAULT_CHECKPOINT_TABLE)?.values() ?? [])];
      expect(stored.map((r) => String(r.signature).startsWith("ed25519:"))).toEqual([false, true]);
      expect(await both.verify()).toMatchObject({ ok: true, checkpoints: 2, events: 4 });
      expect(await withKeys(database, { secret: SECRET, publicKey, secretUntil }).verify()).toMatchObject({ ok: true });
      // Without the secret, the older checkpoint can't be checked.
      expect((await withKeys(database, { publicKey, secretUntil }).verify()).problem).toMatchObject({ checkpoint: 1 });
      // Without secretUntil, the secret's signature doesn't count, and the message says what to set.
      expect((await withKeys(database, { secret: SECRET, privateKey }).verify()).problem).toMatchObject({
        checkpoint: 1,
        message: expect.stringContaining("set checkpoints.secretUntil"),
      });
      const wrong = await withKeys(database, { secret: SECRET, privateKey, secretUntil: "another" }).verify();
      expect(wrong.problem).toMatchObject({
        checkpoint: 2,
        message: expect.stringContaining("isn't checkpoints.secretUntil"),
      });
    });

    it("isn't fooled by someone who has the secret but not the private key", async () => {
      const { privateKey } = await keyPair();
      for (const moved of [false, true]) {
        const database = memoryAdapter();
        const forger = withKeys(database, { secret: SECRET });
        await logEvents(forger, 2);
        const secretUntil = moved ? ((await forger.checkpoint()).head?.hash as string) : undefined;
        const app = withKeys(database, { secret: SECRET, privateKey, ...(secretUntil ? { secretUntil } : {}) });
        await logEvents(app, 4, 2);
        await app.checkpoint();
        expect((await app.verify()).ok).toBe(true);
        // They change an old event, throw the checkpoints away and sign the log again with the secret.
        (database.events[0] as StoredEvent).actorId = "framed";
        (database.tables.get(DEFAULT_CHECKPOINT_TABLE) as Map<string, unknown>).clear();
        await forger.checkpoint();
        expect((await app.verify()).problem).toMatchObject({ kind: "checkpoint" });
        // The app's next checkpoint, signed with the private key, doesn't make up for it.
        await logEvents(app, 2, 6);
        await app.checkpoint();
        expect((await app.verify()).problem).toMatchObject({ kind: "checkpoint" });
      }
    });

    it("finds that the checkpoints up to secretUntil are gone, also after the app signed the log again", async () => {
      const { privateKey } = await keyPair();
      const database = memoryAdapter();
      const before = withKeys(database, { secret: SECRET });
      await logEvents(before, 2);
      const secretUntil = (await before.checkpoint()).head?.hash as string;
      const app = withKeys(database, { secret: SECRET, privateKey, secretUntil });
      (database.tables.get(DEFAULT_CHECKPOINT_TABLE) as Map<string, unknown>).clear();
      expect((await app.verify()).problem).toMatchObject({
        checkpoint: 1,
        message: expect.stringContaining("are gone"),
      });
      await app.checkpoint();
      expect((await app.verify()).problem).toMatchObject({
        checkpoint: 1,
        message: expect.stringContaining("are gone"),
      });
    });

    it("doesn't take the secret's signature on a retention record either", async () => {
      const { privateKey } = await keyPair();
      const database = memoryAdapter();
      const app = opentrail({
        database,
        secret: SECRET,
        retention: { keep: "30d" },
        checkpoints: { delay: 0, privateKey },
      });
      await database.insert(oldEvents(3, 400));
      await app.checkpoint();
      expect((await app.prune()).removed).toBe(3);
      expect((await app.verify()).ok).toBe(true);
      const [record] = [...(database.tables.get(DEFAULT_RETENTION_TABLE)?.values() ?? [])] as [AdapterRow];
      record.signature = await signWithSecret(record.hash);
      expect((await app.verify()).problem).toMatchObject({ kind: "retention" });
    });

    it("can't make a checkpoint with a public key and the secret", async () => {
      const { publicKey } = await keyPair();
      const audit = withKeys(memoryAdapter(), { secret: SECRET, publicKey });
      await logEvents(audit, 1);
      await expect(audit.checkpoint()).rejects.toThrow(/can only verify/);
      const database = memoryAdapter();
      expect(() => opentrail({ database, secret: SECRET, checkpoints: { secretUntil: "x" } })).toThrow(
        /secretUntil needs/,
      );
    });

    it("refuses keys that aren't Ed25519 keys, and needs something to sign or check with", async () => {
      const { privateKey, publicKey } = await keyPair();
      expect(() => opentrail({ database: memoryAdapter(), checkpoints: { privateKey: "not a key!" } })).toThrow(
        /privateKey/,
      );
      expect(() => opentrail({ database: memoryAdapter(), checkpoints: { publicKey: [publicKey, "%%"] } })).toThrow(
        /publicKey/,
      );
      expect(() => opentrail({ database: memoryAdapter(), checkpoints: {} })).toThrow(
        /secret option or OPENTRAIL_SECRET/,
      );
      // Base64 of something else fails when the key is first used.
      const swapped = opentrail({ database: memoryAdapter(), checkpoints: { privateKey: publicKey, delay: 0 } });
      await logEvents(swapped, 1);
      await expect(swapped.checkpoint()).rejects.toThrow(/isn't an Ed25519 private key/);
      expect(privateKey).not.toBe(publicKey);
    });
  });

  it("finds that a hash kept outside the database is no longer in the chain", async () => {
    const { audit, checkpointRows } = setup({ maxEvents: 2 });
    expect((await audit.verify({ expect: "kept" })).problem).toMatchObject({ kind: "checkpoint", checkpoint: 1 });
    await logEvents(audit, 6);
    const hashes = (await audit.checkpoint()).created.map((c) => c.hash);
    expect(await audit.verify({ expect: hashes })).toMatchObject({ ok: true, checkpoints: 3 });
    expect(await audit.verify({ expect: hashes[0] as string })).toMatchObject({ ok: true });
    // Without the kept hash, a checkpoint deleted from the end goes unnoticed.
    checkpointRows().delete("000000000003");
    expect((await audit.verify()).ok).toBe(true);
    const report = await audit.verify({ expect: hashes });
    expect(report).toMatchObject({ ok: false, checkpoints: 2, problem: { kind: "checkpoint", checkpoint: 3 } });
    expect(report.problem?.message).toContain(hashes[2]);
  });

  it("names the first problem across a forged chain", async () => {
    const { audit, rows, make } = setup({ maxEvents: 2 });
    await logEvents(audit, 4);
    await audit.checkpoint();
    // Someone without the secret changes an event and makes new checkpoints over it.
    (rows()[3] as AdapterRow).action = "invoice.deleted";
    expect((await make(OTHER).verify()).ok).toBe(false);
    expect((await audit.verify()).problem).toMatchObject({ kind: "changed", checkpoint: 2, eventId: rows()[3]?.id });
  });

  it("makes one chain when two runs start at once", async () => {
    const { audit, make } = setup({ maxEvents: 3 });
    const other = make();
    await logEvents(audit, 9);
    const [a, b] = await Promise.all([audit.checkpoint(), other.checkpoint()]);
    expect(a.created.length + b.created.length).toBeGreaterThanOrEqual(3);
    expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 3, events: 9 });
  });

  it("needs the checkpoints option and a long secret", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    await expect(audit.checkpoint()).rejects.toThrow(OpentrailError);
    await expect(audit.verify()).rejects.toThrow(/checkpoints option/);
    expect(() => opentrail({ database: memoryAdapter(), secret: "short", checkpoints: {} })).toThrow(/32 characters/);
    expect(() => opentrail({ database: memoryAdapter(), secret: SECRET, checkpoints: { maxEvents: 0 } })).toThrow(
      /maxEvents/,
    );
    expect(() =>
      opentrail({ database: memoryAdapter(), secret: SECRET, checkpoints: { delay: "soon" as "1s" } }),
    ).toThrow(/delay/);
  });

  it("names the plugin column it can't read, instead of calling every event changed", async () => {
    const { audit, database, checkpointRows } = setup();
    await logEvents(audit, 3);
    await audit.checkpoint();
    // The plugin is taken out, or an auditor's copy never had it.
    const without = opentrail({ database, secret: SECRET, checkpoints: { delay: 0 } });
    const { ok, problem } = await without.verify();
    expect(ok).toBe(false);
    expect(problem).toMatchObject({ kind: "checkpoint", checkpoint: 1 });
    expect(problem?.message).toMatch(/values in a plugin column this instance doesn't read: region\./);
    // A plugin with only the column is enough.
    const declared = definePlugin({ id: "old-region", schema: { region: { type: "string" } } });
    const reader = opentrail({ database, secret: SECRET, plugins: [declared], checkpoints: { delay: 0 } });
    expect(await reader.verify()).toMatchObject({ ok: true, events: 3 });

    // Events without plugin columns verify with or without the plugin.
    await logEvents(without, 2, 3);
    await without.checkpoint();
    expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 2, events: 5 });
    const [first, second] = [...checkpointRows().values()] as [AdapterRow, AdapterRow];
    expect([first.version, second.version]).toEqual([2, 1]);

    // The list is part of what is signed.
    first.digests = { ...(first.digests as object), columns: undefined };
    expect((await without.verify()).problem?.message).toMatch(/was changed after it was made/);
  });

  it("says the retention option is missing when events retention removed look deleted", async () => {
    const database = memoryAdapter();
    const app = opentrail({ database, secret: SECRET, retention: { keep: "30d" }, checkpoints: { delay: 0 } });
    await database.insert(oldEvents(3, 400));
    await app.checkpoint();
    expect((await app.prune()).removed).toBe(3);
    const auditor = opentrail({ database, secret: SECRET, checkpoints: { delay: 0 } });
    const { problem } = await auditor.verify();
    expect(problem?.kind).toBe("deleted");
    expect(problem?.message).toMatch(/needs the retention option/);
  });

  it("refuses an adapter that can't read plugin tables", async () => {
    const base = memoryAdapter();
    const { readRows: _r, insertRow: _i, ...rest } = base;
    const audit = opentrail({ database: rest, secret: SECRET, checkpoints: {} });
    await expect(audit.checkpoint()).rejects.toThrow(/readRows/);
  });
});

describe("event hashes", () => {
  const event: StoredEvent = {
    id: minIdAt(Date.UTC(2026, 11, 13)).replace(/0{12}$/, "000000000001"),
    occurredAt: new Date(Date.UTC(2026, 11, 13)),
    action: "invoice.updated",
    outcome: "success",
    actorType: "user",
    actorId: "u_1",
    actorName: null,
    onBehalfOf: null,
    targetType: "invoice",
    targetId: "inv_1",
    targetName: null,
    organizationId: null,
    traceId: null,
    idempotencyKey: null,
    changes: { b: { before: 1, after: 2 }, a: { before: "x", after: null } },
    context: null,
    metadata: null,
    schemaVersion: 1,
  };

  it("don't depend on key order, empty columns or empty plugin fields", async () => {
    const reordered = { ...event, changes: { a: { after: null, before: "x" }, b: { after: 2, before: 1 } } };
    const withEmptyField = { ...event, fields: { region: null } };
    const hash = await hashEvent(event);
    expect(await hashEvent(reordered)).toEqual(hash);
    expect(await hashEvent(withEmptyField)).toEqual(hash);
    expect(await hashEvent({ ...event, fields: { region: "eu" } })).not.toEqual(hash);
    expect(await hashEvent({ ...event, targetName: "Invoice 1" })).not.toEqual(hash);
  });

  it("write JSON with sorted keys", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: undefined }, null], e: new Date(0) })).toBe(
      '{"a":[{"d":1},null],"b":1,"e":"1970-01-01T00:00:00.000Z"}',
    );
  });
});
