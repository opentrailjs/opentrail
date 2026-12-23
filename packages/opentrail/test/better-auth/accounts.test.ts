import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { apiKey } from "@better-auth/api-key";
import { passkey } from "@better-auth/passkey";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { deviceAuthorization, emailOTP, phoneNumber, username } from "better-auth/plugins";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { type AuthAction, authActions, opentrailAudit } from "../../src/better-auth";
import { defineActions, memoryAdapter, opentrail } from "../../src/index";

const PASSWORD = "correct horse battery staple";
const ORIGIN = "http://localhost:3000";

/** A Google ID token for someone, unsigned: the test's provider accepts any, as `verifyIdToken` below says. */
function googleToken(sub: string, email: string, name: string): string {
  const parts = [
    { alg: "none", typ: "JWT" },
    { sub, email, name, email_verified: true },
  ];
  return `${parts.map((p) => Buffer.from(JSON.stringify(p)).toString("base64url")).join(".")}.signature`;
}

/** The passkey plugin's routes, which `getTestInstance`'s types leave out. */
interface PasskeyApi {
  generatePasskeyRegistrationOptions(input: { headers: Headers; returnHeaders: true }): Promise<{
    headers: Headers;
    response: { challenge: string };
  }>;
  verifyPasskeyRegistration(input: { headers: Headers; body: unknown }): Promise<{ id: string } | null>;
  deletePasskey(input: { headers: Headers; body: { id: string } }): Promise<unknown>;
}

async function setup(more: BetterAuthPlugin[] = []) {
  // strictActions proves every event the plugin writes is one it declares.
  const audit = opentrail({
    database: memoryAdapter(),
    actions: defineActions({ ...authActions }),
    strictActions: true,
    logger: { warn: vi.fn() },
  });
  const t = await getTestInstance(
    {
      emailAndPassword: { enabled: true },
      // A Google provider that trusts the made-up tokens above, so linking runs as it does for real.
      socialProviders: { google: { clientId: "test", clientSecret: "test", verifyIdToken: async () => true } },
      // Signing in through Google with a verified account's email links to that account.
      account: { accountLinking: { trustedProviders: ["google"] } },
      plugins: [passkey({ rpID: "localhost", origin: ORIGIN }), apiKey(), ...more, opentrailAudit({ audit })],
    },
    { disableTestUser: true },
  );
  async function person(email: string, name: string) {
    const { user } = await t.auth.api.signUpEmail({ body: { email, password: PASSWORD, name } });
    const { headers } = await t.signInWithUser(email, PASSWORD);
    return { id: user.id, headers };
  }
  const all = async (action: AuthAction) => (await audit.query({ action, limit: 100 })).events;
  return { ...t, audit, person, all };
}

/** The cookies a browser keeps after a response: a later value wins, and `Max-Age=0` removes one. */
function withCookies(headers: Headers, response: Headers): Headers {
  const jar = new Map<string, string>();
  for (const pair of (headers.get("cookie") ?? "").split("; ").filter(Boolean)) {
    jar.set(pair.slice(0, pair.indexOf("=")), pair);
  }
  for (const line of response.getSetCookie()) {
    const [pair = ""] = line.split(";");
    const name = pair.slice(0, pair.indexOf("="));
    if (/;\s*max-age=0/i.test(line)) jar.delete(name);
    else jar.set(name, pair);
  }
  return new Headers({ cookie: [...jar.values()].join("; ") });
}

// A software authenticator: enough CBOR and WebAuthn to register a passkey the real plugin verifies.

function cborHead(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 256) return Buffer.from([(major << 5) | 24, value]);
  return Buffer.from([(major << 5) | 25, value >> 8, value & 0xff]);
}

function cbor(value: unknown): Buffer {
  if (typeof value === "number") return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (typeof value === "string") return Buffer.concat([cborHead(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
  if (value instanceof Map) {
    return Buffer.concat([cborHead(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
  }
  throw new Error("unsupported CBOR value");
}

const b64url = (bytes: Buffer) => bytes.toString("base64url");

/** What a browser sends back from navigator.credentials.create() for `challenge`, with a new P-256 key. */
function registrationResponse(challenge: string) {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const credentialId = randomBytes(16);
  // COSE: kty EC2, alg ES256, crv P-256, x, y.
  const coseKey = cbor(
    new Map<number, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x as string, "base64url")],
      [-3, Buffer.from(jwk.y as string, "base64url")],
    ]),
  );
  const length = Buffer.from([credentialId.length >> 8, credentialId.length & 0xff]);
  const authData = Buffer.concat([
    createHash("sha256").update("localhost").digest(),
    // User present, user verified, attested credential data.
    Buffer.from([0x45]),
    Buffer.alloc(4),
    Buffer.alloc(16),
    length,
    credentialId,
    coseKey,
  ]);
  const attestationObject = cbor(
    new Map<string, unknown>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", authData],
    ]),
  );
  const clientDataJSON = Buffer.from(
    JSON.stringify({ type: "webauthn.create", challenge, origin: ORIGIN, crossOrigin: false }),
  );
  return {
    id: b64url(credentialId),
    rawId: b64url(credentialId),
    type: "public-key",
    response: {
      clientDataJSON: b64url(clientDataJSON),
      attestationObject: b64url(attestationObject),
      transports: ["internal"],
    },
    clientExtensionResults: {},
    authenticatorAttachment: "platform",
  };
}

describe("linked accounts", () => {
  it("records an account a person links and unlinks, and not the one a new person signs up with", async () => {
    const t = await setup();
    const sara = await t.person("sara@example.com", "Sara");
    await t.auth.api.linkSocialAccount({
      headers: sara.headers,
      body: { provider: "google", idToken: { token: googleToken("google-sara", "sara@example.com", "Sara") } },
    });
    // Signing up through Google makes an account too, as part of the sign-up: no link.
    await t.auth.api.signInSocial({
      body: { provider: "google", idToken: { token: googleToken("google-new", "new@example.com", "Newcomer") } },
    });
    expect(await t.all("user.account_linked")).toMatchObject([
      { actor: { id: sara.id }, target: { type: "user", id: sara.id }, metadata: { provider: "google" } },
    ]);
    const accounts = await (await t.auth.$context).internalAdapter.findAccounts(sara.id);
    const google = accounts.find((a) => a.providerId === "google");
    await t.auth.api.unlinkAccount({ headers: sara.headers, body: { accountId: google?.id as string } });
    expect(await t.all("user.account_unlinked")).toMatchObject([
      { actor: { id: sara.id }, target: { id: sara.id }, metadata: { provider: "google" } },
    ]);
  });

  it("records an account linked when someone signs in through a provider with their email", async () => {
    const t = await setup();
    const sara = await t.person("sara@example.com", "Sara");
    // Better Auth links only to an account whose email is verified, as if Sara had clicked the link.
    await (await t.auth.$context).internalAdapter.updateUser(sara.id, { emailVerified: true });
    await t.auth.api.signInSocial({
      body: { provider: "google", idToken: { token: googleToken("google-sara", "sara@example.com", "Sara") } },
    });
    expect(await t.all("user.account_linked")).toMatchObject([
      { actor: { id: sara.id }, target: { id: sara.id }, metadata: { provider: "google" } },
    ]);
  });
});

describe("passkeys", () => {
  it("records a passkey added and removed, with its name, and never the key", async () => {
    const t = await setup();
    const sara = await t.person("sara@example.com", "Sara");
    const api = t.auth.api as unknown as PasskeyApi;
    const options = await api.generatePasskeyRegistrationOptions({ headers: sara.headers, returnHeaders: true });
    const headers = withCookies(sara.headers, options.headers);
    const credential = registrationResponse(options.response.challenge);
    const added = await api.verifyPasskeyRegistration({
      headers,
      body: { response: credential, name: "Laptop" },
    });
    expect(await t.all("user.passkey_added")).toMatchObject([
      {
        actor: { id: sara.id },
        target: { type: "user", id: sara.id },
        metadata: { passkeyId: added?.id, name: "Laptop" },
      },
    ]);
    await api.deletePasskey({ headers, body: { id: added?.id as string } });
    const removed = await t.all("user.passkey_removed");
    expect(removed).toMatchObject([
      { actor: { id: sara.id }, target: { id: sara.id }, metadata: { passkeyId: added?.id, name: "Laptop" } },
    ]);
    expect(JSON.stringify([...(await t.all("user.passkey_added")), ...removed])).not.toContain(
      credential.response.attestationObject,
    );
  });
});

describe("API keys", () => {
  it("records a key created, changed and deleted, by name, and never the key", async () => {
    const t = await setup();
    const sara = await t.person("sara@example.com", "Sara");
    const dawit = await t.person("dawit@example.com", "Dawit");
    const created = await t.auth.api.createApiKey({ headers: sara.headers, body: { name: "CI", expiresIn: 86400 } });
    await t.auth.api.updateApiKey({
      headers: sara.headers,
      body: { keyId: created.id, name: "Deploys", enabled: false },
    });
    // Someone else's key is not theirs to delete: nothing is deleted, and nothing recorded.
    await expect(t.auth.api.deleteApiKey({ headers: dawit.headers, body: { keyId: created.id } })).rejects.toThrow();
    await t.auth.api.deleteApiKey({ headers: sara.headers, body: { keyId: created.id } });
    const target = { type: "api_key", id: created.id };
    expect(await t.all("api_key.created")).toMatchObject([
      { actor: { id: sara.id }, target: { ...target, name: "CI" }, metadata: { expiresAt: expect.any(String) } },
    ]);
    expect(await t.all("api_key.updated")).toMatchObject([
      {
        actor: { id: sara.id },
        target: { ...target, name: "Deploys" },
        changes: { name: { before: "CI", after: "Deploys" }, enabled: { before: true, after: false } },
      },
    ]);
    expect(await t.all("api_key.deleted")).toMatchObject([
      { actor: { id: sara.id }, target: { ...target, name: "Deploys" } },
    ]);
    const everything = (await t.audit.query({ limit: 100 })).events;
    expect(JSON.stringify(everything)).not.toContain(created.key);
  });
});

describe("codes by email and phone", () => {
  const PHONE = "+251911000000";
  async function withCodes() {
    const codes: string[] = [];
    const t = await setup([
      emailOTP({
        sendVerificationOTP: async ({ otp }) => void codes.push(otp),
        changeEmail: { enabled: true },
      }),
      phoneNumber({
        sendOTP: ({ code }) => void codes.push(code),
        sendPasswordResetOTP: ({ code }) => void codes.push(code),
      }),
    ]);
    const post = (path: string, body: unknown, headers = new Headers()) => {
      headers.set("content-type", "application/json");
      headers.set("origin", ORIGIN);
      return t.auth.handler(
        new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers, body: JSON.stringify(body) }),
      );
    };
    return { ...t, post, lastCode: () => codes.at(-1) as string };
  }

  it("records a password reset with a code by email", async () => {
    const t = await withCodes();
    const { id } = await t.person("abebe@example.com", "Abebe");
    await t.post("/email-otp/request-password-reset", { email: "abebe@example.com" });
    const body = { email: "Abebe@example.com", password: "a brand new password" };
    expect((await t.post("/email-otp/reset-password", { ...body, otp: "000000x" })).status).toBe(400);
    expect(await t.all("user.password_reset")).toEqual([]);
    expect((await t.post("/email-otp/reset-password", { ...body, otp: t.lastCode() })).status).toBe(200);
    expect(await t.all("user.password_reset")).toMatchObject([
      { actor: { type: "user", id, name: "Abebe" }, target: { type: "user", id, name: "Abebe" } },
    ]);
    expect(JSON.stringify(await t.all("user.password_reset"))).not.toContain("brand new");
  });

  it("records a password reset with a code by phone", async () => {
    const t = await withCodes();
    const { id, headers } = await t.person("abebe@example.com", "Abebe");
    await t.post("/phone-number/send-otp", { phoneNumber: PHONE });
    const verify = { phoneNumber: PHONE, code: t.lastCode(), updatePhoneNumber: true };
    expect((await t.post("/phone-number/verify", verify, headers)).status).toBe(200);
    await t.post("/phone-number/request-password-reset", { phoneNumber: PHONE });
    const reset = { phoneNumber: PHONE, otp: t.lastCode(), newPassword: "a brand new password" };
    expect((await t.post("/phone-number/reset-password", reset)).status).toBe(200);
    expect(await t.all("user.password_reset")).toMatchObject([{ actor: { id, name: "Abebe" }, target: { id } }]);
  });

  it("records a wrong code to sign in by phone against the number's account", async () => {
    const t = await withCodes();
    const { id, headers } = await t.person("abebe@example.com", "Abebe");
    await t.post("/phone-number/send-otp", { phoneNumber: PHONE });
    // Someone signed in who mistypes the code for their new number isn't signing in.
    const wrong = { phoneNumber: PHONE, code: "wrong!" };
    expect((await t.post("/phone-number/verify", { ...wrong, updatePhoneNumber: true }, headers)).status).toBe(400);
    const add = { phoneNumber: PHONE, code: t.lastCode(), updatePhoneNumber: true };
    expect((await t.post("/phone-number/verify", add, headers)).status).toBe(200);
    const failed = async () => (await t.all("user.signed_in")).filter((e) => e.outcome === "failure");
    expect(await failed()).toEqual([]);

    await t.post("/phone-number/send-otp", { phoneNumber: PHONE });
    expect((await t.post("/phone-number/verify", wrong)).status).toBe(400);
    expect(await failed()).toMatchObject([
      { actor: { id }, target: { id }, metadata: { method: "phone-number", reason: "INVALID_OTP" } },
    ]);
  });

  it("records an email changed with a code", async () => {
    const t = await withCodes();
    const { id, headers } = await t.person("abebe@example.com", "Abebe");
    await t.post("/email-otp/request-email-change", { newEmail: "abebe@new.example.com" }, headers);
    const change = { newEmail: "abebe@new.example.com", otp: t.lastCode() };
    expect((await t.post("/email-otp/change-email", change, headers)).status).toBe(200);
    expect(await t.all("user.email_changed")).toMatchObject([
      {
        actor: { id },
        target: { id },
        changes: { email: { before: "abebe@example.com", after: "abebe@new.example.com" } },
      },
    ]);
  });
});

describe("failed sign-ins by username and phone", () => {
  it("records them against the account, when there is one", async () => {
    const t = await setup([username(), phoneNumber()]);
    const person = { email: "abebe@example.com", password: PASSWORD, name: "Abebe" };
    const { user } = await t.auth.api.signUpEmail({ body: { ...person, username: "Abebe_1" } as typeof person });
    await (await t.auth.$context).internalAdapter.updateUser(user.id, { phoneNumber: "+251911000000" });
    const signIn = async (path: string, body: object) => {
      const headers = { "content-type": "application/json", origin: ORIGIN };
      const init = { method: "POST", headers, body: JSON.stringify({ ...body, password: "not the password" }) };
      expect((await t.auth.handler(new Request(`${ORIGIN}/api/auth${path}`, init))).status).toBe(401);
      return (await t.all("user.signed_in"))[0];
    };
    const known = { outcome: "failure", actor: { id: user.id, name: "Abebe" }, target: { id: user.id } };
    // Better Auth reads a username in lower case.
    expect(await signIn("/sign-in/username", { username: "ABEBE_1" })).toMatchObject({
      ...known,
      metadata: { method: "username" },
    });
    expect(await signIn("/sign-in/phone-number", { phoneNumber: "+251911000000" })).toMatchObject({
      ...known,
      metadata: { method: "phone-number" },
    });
    const unknown = await signIn("/sign-in/username", { username: "nobody_here" });
    expect(unknown).toMatchObject({ outcome: "failure", actor: { id: "unknown" } });
    expect(JSON.stringify(unknown)).not.toContain("nobody_here");
  });

  it("reads a username as the username() plugin is told to", async () => {
    const t = await setup([username({ usernameNormalization: false })]);
    const person = { email: "abebe@example.com", password: PASSWORD, name: "Abebe" };
    const { user } = await t.auth.api.signUpEmail({ body: { ...person, username: "Abebe_1" } as typeof person });
    const api = t.auth.api as unknown as { signInUsername(input: { body: object }): Promise<unknown> };
    await expect(api.signInUsername({ body: { username: "Abebe_1", password: "not the password" } })).rejects.toThrow();
    expect((await t.all("user.signed_in"))[0]).toMatchObject({ outcome: "failure", actor: { id: user.id } });
  });
});

describe("sign-ins from routes the plugin doesn't know", () => {
  /** Signs a person in as `@better-auth/sso` does at its callback, or as a plugin of the app's own would. */
  const signsIn = (path: string) => ({
    id: "signs-in",
    endpoints: {
      signsIn: createAuthEndpoint(path, { method: "GET" }, async (ctx) => {
        const found = await ctx.context.internalAdapter.findUserByEmail(String(ctx.headers?.get("x-email")));
        if (!found) throw ctx.error("NOT_FOUND");
        const session = await ctx.context.internalAdapter.createSession(found.user.id);
        await setSessionCookie(ctx, { session, user: found.user });
        throw ctx.redirect("/dashboard");
      }),
    },
  });

  async function withPlugins(plugins: unknown[]) {
    const audit = opentrail({
      database: memoryAdapter(),
      actions: defineActions({ ...authActions }),
      strictActions: true,
      logger: { warn: vi.fn() },
    });
    const t = await getTestInstance(
      { emailAndPassword: { enabled: true }, plugins: [...(plugins as []), opentrailAudit({ audit })] },
      { disableTestUser: true },
    );
    const { user } = await t.auth.api.signUpEmail({
      body: { email: "abebe@example.com", password: PASSWORD, name: "Abebe" },
    });
    const call = (path: string, init: RequestInit = {}) =>
      t.auth.handler(new Request(`${ORIGIN}/api/auth${path}`, init));
    const signIns = async () => (await audit.query({ action: "user.signed_in" })).events;
    return { ...t, audit, user, call, signIns };
  }

  it.each([
    ["/sso/callback/:providerId", "/sso/callback/acme-okta", { method: "sso", provider: "acme-okta" }],
    ["/sso/saml2/sp/acs/:providerId", "/sso/saml2/sp/acs/acme-saml", { method: "sso", provider: "acme-saml" }],
    ["/kiosk/enter", "/kiosk/enter", { method: "kiosk" }],
  ])("records a sign-in at %s", async (route, path, metadata) => {
    const t = await withPlugins([signsIn(route)]);
    // Signing up signed Abebe in already, and says so as user.signed_up.
    expect(await t.signIns()).toEqual([]);
    const response = await t.call(path, { headers: { "x-email": "abebe@example.com" } });
    expect(response.status).toBe(302);
    const events = await t.signIns();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ outcome: "success", actor: { id: t.user.id, name: "Abebe" }, metadata });
    // The same person again, with that session: it's renewed, not a sign-in.
    const headers = withCookies(new Headers(), response.headers);
    headers.set("x-email", "abebe@example.com");
    await t.call(path, { headers });
    expect(await t.signIns()).toHaveLength(1);
  });

  it("records a sign-in on another device, once its code is approved", async () => {
    const t = await withPlugins([deviceAuthorization({ validateClient: () => true, verificationUri: "/device" })]);
    const { headers } = await t.signInWithUser("abebe@example.com", PASSWORD);
    const before = (await t.signIns()).length;
    const json = (body: unknown, more: Record<string, string> = {}) => ({
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, ...more },
      body: JSON.stringify(body),
    });
    const code = (await (await t.call("/device/code", json({ client_id: "cli" }))).json()) as Record<string, string>;
    const cookie = headers.get("cookie") as string;
    await t.call(`/device?user_code=${code.user_code}`, { headers: { cookie } });
    expect((await t.call("/device/approve", json({ userCode: code.user_code }, { cookie }))).status).toBe(200);
    expect(await t.signIns()).toHaveLength(before);
    const token = await t.call(
      "/device/token",
      json({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: code.device_code,
        client_id: "cli",
      }),
    );
    expect(token.status).toBe(200);
    const events = await t.signIns();
    expect(events).toHaveLength(before + 1);
    expect(events[0]).toMatchObject({ actor: { id: t.user.id }, metadata: { method: "device" } });
  });

  it("doesn't call a new password a sign-in, though it starts a new session", async () => {
    const t = await withPlugins([]);
    const { headers } = await t.signInWithUser("abebe@example.com", PASSWORD);
    const before = (await t.signIns()).length;
    await t.auth.api.changePassword({
      headers,
      body: { currentPassword: PASSWORD, newPassword: `${PASSWORD} again`, revokeOtherSessions: true },
    });
    expect(await t.signIns()).toHaveLength(before);
  });
});
