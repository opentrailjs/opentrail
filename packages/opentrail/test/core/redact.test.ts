import { describe, expect, it } from "vitest";
import { OpentrailError } from "../../src/errors";
import { createRedactor, REDACTED } from "../../src/redact";
import { tableNameRedactor } from "../../src/redact-table";

describe("redaction", () => {
  const SECRET = "an-app-secret-of-at-least-32-chars!!";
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
    // Short spellings, and secrets with other names.
    "passwd",
    "pwd",
    "pass",
    "SMTP_PASS",
    "dbPass",
    "dbpass",
    "smtp_pass",
    "smtppass",
    "passcode",
    "jwt",
    "privateKey",
    "private_key",
    "cvv",
    "cvc",
    // Credentials, connection strings, recovery codes and personal numbers.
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
    "socialSecurityNumber",
    "creditCard",
    "credit_card_number",
    "bankAccountNumber",
    "routingNumber",
    // Codes sent to a person, and keys that sign or encrypt.
    "mfaCode",
    "mfa_code",
    "verificationCode",
    "securityCode",
    "signingKey",
    "encryption_key",
    // Backup and recovery codes, session ids, bearer tokens, PINs and IBANs.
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
    "bankAccountId",
    "bypass",
    "boardingPass",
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

  it("keeps a yes or no, and a count of tokens, which are never secrets", async () => {
    const kept = {
      hasPassword: true,
      cookieConsent: false,
      maxTokens: 4096,
      usage: { prompt_tokens: 12, completionTokens: 0, tokenCount: 12, tokens: 24 },
    };
    expect(await r.redactValue(kept)).toEqual(kept);
    expect(await r.redactChanges({ passwordSet: { before: false, after: true } })).toEqual({
      passwordSet: { before: false, after: true },
    });
    const hidden = { token: 482913, pin: 1234, otp: 482913, tokens: ["a"], maxTokens: "sk_live_1" };
    expect(await r.redactValue(hidden)).toEqual(Object.fromEntries(Object.keys(hidden).map((k) => [k, REDACTED])));
    // The app's own keys hide every value.
    const own = createRedactor({ keys: ["maxTokens", "hasPassword"] });
    expect(await own.redactValue({ maxTokens: 1, hasPassword: true })).toEqual({
      maxTokens: REDACTED,
      hasPassword: REDACTED,
    });
  });

  it("matches app keys in any language, and only the fields they name", async () => {
    const own = createRedactor({ keys: ["密码", "ስልክ", "Straße"], tables: { customer: ["téléphone"] } });
    const row = {
      密码: "a",
      用户密码: "b",
      ስልክ: "c",
      straße: "d",
      "te\u0301le\u0301phone": "e",
      名字: "Li",
      ስም: "Sara",
      plan: "pro",
    };
    expect(await own.redactValue(row, "customer")).toEqual({
      密码: REDACTED,
      用户密码: REDACTED,
      ስልክ: REDACTED,
      straße: REDACTED,
      "te\u0301le\u0301phone": REDACTED,
      名字: "Li",
      ስም: "Sara",
      plan: "pro",
    });
  });

  it("keeps a table's keys in any language apart from the keys for every event", async () => {
    const redact = tableNameRedactor(
      { keys: ["密码"], tables: { customers: ["电话"] } },
      "customers",
      "customer",
      undefined,
    );
    expect(await redact?.({ 电话: { before: "1", after: "2" }, 名字: { before: "a", after: "b" } })).toEqual({
      电话: { before: REDACTED, after: REDACTED },
      名字: { before: "a", after: "b" },
    });
  });

  it("refuses a key with no letters or digits, which would match nothing or everything", () => {
    expect(() => createRedactor({ keys: ["_"] })).toThrow('The redact key "_" has no letters or digits.');
    expect(() => createRedactor({ tables: { customer: [{ key: "", mode: "hash" }] } })).toThrow(OpentrailError);
  });

  it("adds app keys to every event, matching any spelling", async () => {
    const custom = createRedactor({ keys: ["taxId"] });
    const out = await custom.redactValue({ taxId: "1", tax_id: "2", TAXID: "3", password: "4", taxRate: 5 });
    expect(out).toEqual({ taxId: REDACTED, tax_id: REDACTED, TAXID: REDACTED, password: REDACTED, taxRate: 5 });
  });

  it("matches app keys by word, as it matches the default keys", async () => {
    const custom = createRedactor(
      {
        keys: ["salary", { key: "email", mode: "hash" }],
        tables: { employee: [{ key: "phone", mode: "hash" }] },
      },
      SECRET,
    );
    expect(
      await custom.redactValue({ baseSalary: 1, salary_amount: 2, basesalary: 3, salaried: true, salesTotal: 4 }),
    ).toEqual({ baseSalary: REDACTED, salary_amount: REDACTED, basesalary: REDACTED, salaried: true, salesTotal: 4 });
    const hashed = await custom.redactValue({ workEmail: "a@x.com", mobilePhone: "555", emailed: true }, "employee");
    expect(hashed.workEmail).toMatch(/^hmac-sha256:/);
    expect(hashed.mobilePhone).toMatch(/^hmac-sha256:/);
    expect(hashed.emailed).toBe(true);
    expect(await custom.redactValue({ mobilePhone: "555" }, "invoice")).toEqual({ mobilePhone: "555" });
  });

  it("redacts a key two app keys match, one to hash and one to redact", async () => {
    const custom = createRedactor({ keys: [{ key: "email", mode: "hash" }, "workEmail"] }, SECRET);
    expect(await custom.redactValue({ workEmail: "a@x.com" })).toEqual({ workEmail: REDACTED });
  });

  it("adds per-table keys only for that table", async () => {
    const custom = createRedactor({ tables: { employee: ["salary"] } });
    expect(await custom.redactValue({ salary: 10 }, "employee")).toEqual({ salary: REDACTED });
    expect(await custom.redactValue({ salary: 10 }, "invoice")).toEqual({ salary: 10 });
  });

  it("stores hash-mode keys as a hash, so a change still shows", async () => {
    const custom = createRedactor({ keys: [{ key: "email", mode: "hash" }] }, SECRET);
    const out = await custom.redactChanges({ email: { before: "a@x.com", after: "b@x.com" } });
    expect(out.email?.before).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
    expect(out.email?.after).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
    expect(out.email?.before).not.toBe(out.email?.after);
    const same = await custom.redactChanges({ email: { before: "a@x.com", after: "a@x.com" } });
    expect(same.email?.before).toBe(same.email?.after);
  });

  it("uses HMAC with a key from the app's secret, so a short value can't be guessed from its hash", async () => {
    const keyed = createRedactor({ keys: [{ key: "salary", mode: "hash" }] }, SECRET);
    const other = createRedactor({ keys: [{ key: "salary", mode: "hash" }] }, "another-app-secret-of-32-chars-long!");
    const a = await keyed.redactValue({ salary: 5000 });
    expect(a.salary).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
    expect((await keyed.redactValue({ salary: 5000 })).salary).toBe(a.salary);
    expect((await other.redactValue({ salary: 5000 })).salary).not.toBe(a.salary);
    expect(() => createRedactor({ keys: [{ key: "salary", mode: "hash" }] })).toThrow(/OPENTRAIL_SECRET/);
  });

  it("keeps empty values empty in hash mode", async () => {
    const custom = createRedactor({ keys: [{ key: "email", mode: "hash" }] }, SECRET);
    const out = await custom.redactChanges({ email: { before: null, after: "b@x.com" } });
    expect(out.email?.before).toBeNull();
  });

  it("never lets an app downgrade a default key to hash", async () => {
    const custom = createRedactor({ keys: [{ key: "password", mode: "hash" }] }, SECRET);
    expect(await custom.redactValue({ password: "p" })).toEqual({ password: REDACTED });
  });
});
