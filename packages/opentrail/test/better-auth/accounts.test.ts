import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { apiKey } from "@better-auth/api-key";
import { passkey } from "@better-auth/passkey";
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

async function setup() {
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
      plugins: [passkey({ rpID: "localhost", origin: ORIGIN }), apiKey(), opentrailAudit({ audit })],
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
