import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { DEFAULT_CHECKPOINT_TABLE } from "../../src/checkpoint-config";
import { opentrail } from "../../src/opentrail";

const SECRET = "one-app-secret-that-is-at-least-32-chars";
const OLD = "an-older-app-secret-of-at-least-32-chars!";
const encoder = new TextEncoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** HMAC-SHA-256 with the secret's own bytes as the key: what a feature must not use. */
async function rawHmac(secret: string, text: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(text)));
}
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

const alice = { type: "user" as const, id: "user_alice", name: "Alice Doe" };

/** An app that uses every feature that needs the secret. */
function app(database = memoryAdapter(), secret?: string | string[]) {
  return opentrail({
    database,
    ...(secret === undefined ? {} : { secret }),
    checkpoints: { delay: 0 },
    personalData: { cacheTtl: 0 },
    redact: { keys: [{ key: "salary", mode: "hash" }] },
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("one secret", () => {
  it("serves context headers, checkpoints, personal data and hashing", async () => {
    const database = memoryAdapter();
    const audit = app(database, SECRET);
    const headers = await audit.withContext({ actor: alice }, () => audit.contextHeaders());
    const logged = await audit.withHeaders(headers, () =>
      audit.log({ action: "user.updated", target: alice, metadata: { salary: 5000 } }),
    );
    expect(logged?.context?.contextHeader).toBe("verified");
    expect(logged?.metadata?.salary).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
    // The name is stored encrypted, and reads back.
    expect(JSON.stringify(database.events)).not.toContain("Alice Doe");
    expect((await audit.query()).events[0]?.actor.name).toBe("Alice Doe");
    await sleep(5);
    expect((await audit.checkpoint()).created).toHaveLength(1);
    expect(await audit.verify()).toMatchObject({ ok: true, checkpoints: 1, events: 1 });
  });

  it("is read from OPENTRAIL_SECRET when the option isn't set", async () => {
    vi.stubEnv("OPENTRAIL_SECRET", SECRET);
    const database = memoryAdapter();
    const fromEnv = app(database);
    await fromEnv.log({ action: "user.updated", target: alice, metadata: { salary: 5000 } });
    await sleep(5);
    await fromEnv.checkpoint();
    vi.unstubAllEnvs();
    // The same secret given as the option reads and verifies everything.
    const fromOption = app(database, SECRET);
    expect((await fromOption.query()).events[0]?.target?.name).toBe("Alice Doe");
    expect(await fromOption.verify()).toMatchObject({ ok: true, checkpoints: 1 });
    // The option wins over the environment.
    vi.stubEnv("OPENTRAIL_SECRET", OLD);
    expect(await app(database, SECRET).verify()).toMatchObject({ ok: true });
    expect(await app(database).verify()).toMatchObject({ ok: false });
  });

  it("gives each feature its own key, never the secret itself", async () => {
    const database = memoryAdapter();
    const audit = app(database, SECRET);
    const logged = await audit.log({ action: "user.updated", metadata: { salary: 5000 } });
    expect(logged?.metadata?.salary).not.toBe(`hmac-sha256:${hex(await rawHmac(SECRET, "5000"))}`);
    await sleep(5);
    await audit.checkpoint();
    const [checkpoint] = [...(database.tables.get(DEFAULT_CHECKPOINT_TABLE)?.values() ?? [])];
    const signature = String(checkpoint?.signature);
    const raw = Buffer.from(await rawHmac(SECRET, String(checkpoint?.hash))).toString("base64url");
    expect(signature).not.toBe(raw);
    // The same secret always gives the same hash, so hashed values can still be compared.
    const again = await audit.log({ action: "user.updated", metadata: { salary: 5000 } });
    expect(again?.metadata?.salary).toBe(logged?.metadata?.salary);
  });

  it("rotates: the first secret makes new things, and every listed one reads old ones", async () => {
    const database = memoryAdapter();
    const before = app(database, OLD);
    const headers = await before.withContext({ actor: alice }, () => before.contextHeaders());
    await before.log({ action: "user.updated", target: alice });
    await sleep(5);
    await before.checkpoint();

    const rotated = app(database, [SECRET, OLD]);
    const e = await rotated.withHeaders(headers, () => rotated.log({ action: "user.viewed" }));
    expect(e?.context?.contextHeader).toBe("verified");
    expect((await rotated.query()).events.map((x) => x.target?.name)).toContain("Alice Doe");
    await sleep(5);
    await rotated.checkpoint();
    expect(await rotated.verify()).toMatchObject({ ok: true, checkpoints: 2 });
    expect(await rotated.rewrapKeys()).toMatchObject({ rewrapped: 1 });
    // Once the keys are rewrapped and the checkpoints made, only the new secret is left to read
    // the people's data; the old checkpoint still needs the old secret to verify.
    expect((await app(database, SECRET).query()).events.map((x) => x.target?.name)).toContain("Alice Doe");
  });

  it("takes a list with an old secret that isn't set any more, but not without the first", async () => {
    const unset: string | undefined = undefined;
    const database = memoryAdapter();
    const checkpoints = { delay: 0 };
    const audit = opentrail({ database, checkpoints, secret: [SECRET, unset] });
    await audit.log({ action: "invoice.created" });
    await audit.checkpoint();
    expect((await opentrail({ database, checkpoints, secret: SECRET }).verify()).ok).toBe(true);
    expect(() => opentrail({ database, checkpoints, secret: [unset, SECRET] })).toThrow(/first secret isn't set/);
  });

  it("needs a secret, from the option or OPENTRAIL_SECRET, for the features that use one", async () => {
    const database = memoryAdapter();
    expect(() => opentrail({ database, personalData: {} })).toThrow(/secret option or OPENTRAIL_SECRET/);
    expect(() => opentrail({ database, checkpoints: {} })).toThrow(/secret option or OPENTRAIL_SECRET/);
    await expect(opentrail({ database }).contextHeaders()).rejects.toThrow(/secret option or OPENTRAIL_SECRET/);
    // A hash made without a key is found by trying every salary, and the log can't be put right afterwards.
    expect(() => opentrail({ database, redact: { keys: ["taxId", { key: "salary", mode: "hash" }] } })).toThrow(
      /secret option or OPENTRAIL_SECRET/,
    );
    opentrail({ database, redact: { keys: ["salary"], tables: { user: ["phone"] } } });
    expect(() => opentrail({ database, secret: "short" })).toThrow(/secret must be at least 32 characters/);
    vi.stubEnv("OPENTRAIL_SECRET", "short");
    expect(() => opentrail({ database })).toThrow(/OPENTRAIL_SECRET must be at least 32 characters/);
  });

  it("refuses the per-feature secrets it replaced, naming the option to use", () => {
    const database = memoryAdapter();
    const old = [
      { contextSecret: SECRET },
      { checkpoints: { secret: SECRET } },
      { personalData: { secret: SECRET } },
      { redact: { hashKey: SECRET } },
    ];
    for (const options of old) {
      expect(() => opentrail({ database, ...options } as never)).toThrow(/is now the secret option/);
    }
  });
});
