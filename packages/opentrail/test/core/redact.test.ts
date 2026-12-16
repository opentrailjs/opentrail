import { describe, expect, it } from "vitest";
import { createRedactor, REDACTED } from "../../src/redact";

describe("redaction", () => {
  const r = createRedactor();

  it.each([
    "password",
    "passwordHash",
    "newPassword",
    "token",
    "accessToken",
    "refresh_token",
    "tokens",
    "clientSecret",
    "apiKey",
    "api_key",
    "X-Api-Key",
    "authorization",
    "Authorization",
    "cookie",
    "setCookie",
    "otp",
    "otpCode",
    "cardNumber",
    "card_number",
    // Written in one piece, with no word breaks to split on.
    "newpassword",
    "userpassword",
    "accesstoken",
    "apikey",
    "APIKEY",
    "xapikey",
    "clientsecret",
    "cardnumber",
    "totp",
    // Added in the phase 5 security review.
    "passwd",
    "pwd",
    "jwt",
    "privateKey",
    "private_key",
    "cvv",
    "cvc",
    // Added in the release review.
    "credential",
    "credentials",
    "dbCredentials",
    "passphrase",
    "accessKey",
    "access_key",
    "AWS_ACCESS_KEY_ID",
    "connectionString",
    "connection_string",
    "dsn",
    "sentryDsn",
    "ssn",
    // Added for S6 in the December 2026 review.
    "backupCodes",
    "backup_codes",
    "recoveryCodes",
    "recovery_code",
    "sessionId",
    "session_id",
    "bearer",
    "pin",
    "pinCode",
    "iban",
    "payoutIban",
  ])("redacts %s by default", async (key) => {
    const out = await r.redactValue({ [key]: "s3cret" });
    expect(out[key]).toBe(REDACTED);
  });

  it.each([
    "tokenizer",
    "author",
    "footprint",
    "secretary",
    "keyboard",
    "apiVersion",
    "cards",
    "description",
    "publicKey",
    "cardholder",
    "access",
    "accessLevel",
    "keyboardAccess",
    "connection",
    "lesson",
    "classes",
    "business",
    "pinned",
    "opinion",
    "shipping",
    "sessionCount",
    "backupDate",
    "recoveryEmail",
  ])("keeps %s", async (key) => {
    const out = await r.redactValue({ [key]: "visible" });
    expect(out[key]).toBe("visible");
  });

  it("keeps a __proto__ key as a plain key and still redacts inside it", async () => {
    const input = JSON.parse('{"__proto__": {"password": "s3cret", "name": "a"}}');
    const out = (await r.redactValue(input)) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.hasOwn(out, "__proto__")).toBe(true);
    expect(JSON.stringify(out)).toBe('{"__proto__":{"password":"[REDACTED]","name":"a"}}');
    const changes = await r.redactChanges(JSON.parse('{"__proto__": {"before": {"token": "t"}, "after": null}}'));
    expect(JSON.stringify(changes)).toBe('{"__proto__":{"before":{"token":"[REDACTED]"},"after":null}}');
  });

  it("redacts at any depth, including inside arrays", async () => {
    const out = await r.redactValue({
      user: { profile: { settings: [{ apiKey: "k", name: "ok" }] } },
      headers: [["x", { authorization: "Bearer abc" }]],
    });
    expect(out).toEqual({
      user: { profile: { settings: [{ apiKey: REDACTED, name: "ok" }] } },
      headers: [["x", { authorization: REDACTED }]],
    });
  });

  it("redacts both sides of a changed field", async () => {
    const out = await r.redactChanges({
      password: { before: "old", after: "new" },
      price: { before: 100, after: 120 },
      settings: { before: { token: "a" }, after: { token: "b", theme: "dark" } },
    });
    expect(out).toEqual({
      password: { before: REDACTED, after: REDACTED },
      price: { before: 100, after: 120 },
      settings: { before: { token: REDACTED }, after: { token: REDACTED, theme: "dark" } },
    });
  });

  it("does not change the input", async () => {
    const input = { nested: { password: "p" } };
    await r.redactValue(input);
    expect(input.nested.password).toBe("p");
  });

  it("handles circular objects", async () => {
    const a: Record<string, unknown> = { name: "a" };
    a.self = a;
    const out = await r.redactValue(a);
    expect(out.self).toBe("[Circular]");
  });

  it("adds app keys to every event, matching any spelling", async () => {
    const custom = createRedactor({ keys: ["taxId"] });
    const out = await custom.redactValue({ taxId: "1", tax_id: "2", TAXID: "3", password: "4", taxRate: 5 });
    expect(out).toEqual({ taxId: REDACTED, tax_id: REDACTED, TAXID: REDACTED, password: REDACTED, taxRate: 5 });
  });

  it("matches app keys by word, as it matches the default keys", async () => {
    const custom = createRedactor({
      keys: ["salary", { key: "email", mode: "hash" }],
      tables: { employee: [{ key: "phone", mode: "hash" }] },
    });
    expect(
      await custom.redactValue({ baseSalary: 1, salary_amount: 2, basesalary: 3, salaried: true, salesTotal: 4 }),
    ).toEqual({ baseSalary: REDACTED, salary_amount: REDACTED, basesalary: REDACTED, salaried: true, salesTotal: 4 });
    const hashed = await custom.redactValue({ workEmail: "a@x.com", mobilePhone: "555", emailed: true }, "employee");
    expect(hashed.workEmail).toMatch(/^sha256:/);
    expect(hashed.mobilePhone).toMatch(/^sha256:/);
    expect(hashed.emailed).toBe(true);
    expect(await custom.redactValue({ mobilePhone: "555" }, "invoice")).toEqual({ mobilePhone: "555" });
  });

  it("redacts a key two app keys match, one to hash and one to redact", async () => {
    const custom = createRedactor({ keys: [{ key: "email", mode: "hash" }, "workEmail"] });
    expect(await custom.redactValue({ workEmail: "a@x.com" })).toEqual({ workEmail: REDACTED });
  });

  it("adds per-table keys only for that table", async () => {
    const custom = createRedactor({ tables: { employee: ["salary"] } });
    expect(await custom.redactValue({ salary: 10 }, "employee")).toEqual({ salary: REDACTED });
    expect(await custom.redactValue({ salary: 10 }, "invoice")).toEqual({ salary: 10 });
  });

  it("stores hash-mode keys as a hash, so a change still shows", async () => {
    const custom = createRedactor({ keys: [{ key: "email", mode: "hash" }] });
    const out = await custom.redactChanges({ email: { before: "a@x.com", after: "b@x.com" } });
    expect(out.email?.before).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(out.email?.after).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(out.email?.before).not.toBe(out.email?.after);
    const same = await custom.redactChanges({ email: { before: "a@x.com", after: "a@x.com" } });
    expect(same.email?.before).toBe(same.email?.after);
  });

  it("uses HMAC with hashKey, so a short value can't be guessed from its hash", async () => {
    const plain = createRedactor({ keys: [{ key: "salary", mode: "hash" }] });
    const keyed = createRedactor({ keys: [{ key: "salary", mode: "hash" }], hashKey: "a-secret-of-16+chars" });
    const other = createRedactor({ keys: [{ key: "salary", mode: "hash" }], hashKey: "another-secret-key!!" });
    const a = await keyed.redactValue({ salary: 5000 });
    expect(a.salary).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
    expect((await keyed.redactValue({ salary: 5000 })).salary).toBe(a.salary);
    expect((await other.redactValue({ salary: 5000 })).salary).not.toBe(a.salary);
    expect((await plain.redactValue({ salary: 5000 })).salary).not.toBe(a.salary);
  });

  it("refuses a short hashKey", () => {
    expect(() => createRedactor({ hashKey: "short" })).toThrow(/at least 16/);
  });

  it("keeps empty values empty in hash mode", async () => {
    const custom = createRedactor({ keys: [{ key: "email", mode: "hash" }] });
    const out = await custom.redactChanges({ email: { before: null, after: "b@x.com" } });
    expect(out.email?.before).toBeNull();
  });

  it("never lets an app downgrade a default key to hash", async () => {
    const custom = createRedactor({ keys: [{ key: "password", mode: "hash" }] });
    expect(await custom.redactValue({ password: "p" })).toEqual({ password: REDACTED });
  });
});
