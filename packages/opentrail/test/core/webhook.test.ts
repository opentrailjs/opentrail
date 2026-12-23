import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { type CloudEvent, cloudEvents } from "../../src/formats";
import { opentrail } from "../../src/opentrail";
import { generateWebhookSecret, signWebhook, verifyWebhook, type WebhookPayload, webhookSink } from "../../src/webhook";

// Standard Webhooks secrets: whsec_ and the key in base64.
const SECRET = `whsec_${Buffer.from("opentrail-webhook-test-secret-of-32-bytes").toString("base64")}`;
const OTHER = `whsec_${Buffer.from("another-webhook-test-secret-of-32-bytes").toString("base64")}`;

interface Received {
  headers: IncomingMessage["headers"];
  body: string;
}

/** A local receiver that answers with the next status in `statuses` (then 200). */
async function receiver(statuses: number[] = []) {
  const received: Received[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      received.push({ headers: req.headers, body });
      res.statusCode = statuses.shift() ?? 200;
      res.end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/opentrail`, received };
}

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

function setup(url: string, extra: Partial<Parameters<typeof webhookSink>[0]> = {}) {
  return opentrail({
    database: memoryAdapter(),
    plugins: [webhookSink({ url, secret: SECRET, retry: { base: 0 }, ...extra })],
    logger: { warn: () => {} },
  });
}

describe("webhookSink", () => {
  it("POSTs signed batches of events, oldest first", async () => {
    const { url, received } = await receiver();
    const audit = setup(url, { batchSize: 2, headers: { authorization: "Bearer key" } });
    await audit.log({ action: "invoice.created", target: { type: "invoice", id: "1" } });
    await audit.log({ action: "invoice.paid", target: { type: "invoice", id: "1" } });
    await audit.log({ action: "invoice.sent", target: { type: "invoice", id: "1" } });

    expect((await audit.deliver()).sinks[0]).toMatchObject({ id: "webhook", sent: 3, caughtUp: true });
    expect(received).toHaveLength(2);
    expect(received[0]?.headers["content-type"]).toBe("application/json");
    expect(received[0]?.headers.authorization).toBe("Bearer key");
    expect(received[0]?.headers["opentrail-attempt"]).toBe("1");

    const payloads: WebhookPayload[] = [];
    for (const r of received) {
      const p = await verifyWebhook(r.body, r.headers, { secret: SECRET });
      expect(p).not.toBeNull();
      payloads.push(p as WebhookPayload);
    }
    const events = payloads.flatMap((p) => p.events);
    expect(events.map((e) => e.action)).toEqual(["invoice.created", "invoice.paid", "invoice.sent"]);
    expect(typeof events[0]?.occurredAt).toBe("string");
    // Each batch has its own Standard Webhooks id.
    expect(new Set(received.map((r) => r.headers["webhook-id"])).size).toBe(2);
  });

  it("follows Standard Webhooks: an id kept when a batch is sent again, a timestamp and a v1 signature", async () => {
    const { url, received } = await receiver([503]);
    const audit = setup(url);
    await audit.log({ action: "invoice.created" });
    await audit.deliver();
    await audit.deliver();
    const [first, second] = received;
    const id = String(first?.headers["webhook-id"]);
    expect(id).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(second?.headers["webhook-id"]).toBe(id);
    const t = String(second?.headers["webhook-timestamp"]);
    expect(Math.abs(Number(t) - Date.now() / 1000)).toBeLessThan(60);
    // Checked by hand, as the spec says: HMAC-SHA256 of id.timestamp.body, keyed with the secret's bytes.
    const key = Buffer.from(SECRET.slice("whsec_".length), "base64");
    const mac = createHmac("sha256", key).update(`${id}.${t}.${second?.body}`).digest("base64");
    expect(second?.headers["webhook-signature"]).toBe(`v1,${mac}`);
    expect(second?.headers["opentrail-signature"]).toBeUndefined();
  });

  it("sends the id and time without a secret, and no signature", async () => {
    const { url, received } = await receiver();
    const audit = opentrail({ database: memoryAdapter(), plugins: [webhookSink({ url })], logger: { warn: () => {} } });
    await audit.log({ action: "invoice.created" });
    await audit.deliver();
    expect(received[0]?.headers["webhook-id"]).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(received[0]?.headers["webhook-timestamp"]).toMatch(/^[0-9]+$/);
    expect(received[0]?.headers["webhook-signature"]).toBeUndefined();
  });

  it("refuses a secret that isn't set, instead of sending without a signature", () => {
    const unset: string | undefined = undefined;
    expect(() => webhookSink({ url: "https://siem.example.com", secret: unset })).toThrow(/secret isn't set/);
    expect(() => webhookSink({ url: "https://siem.example.com", secret: [unset, SECRET] })).toThrow(
      /first secret isn't set/,
    );
    // One you are done with may be gone.
    expect(() => webhookSink({ url: "https://siem.example.com", secret: [SECRET, unset] })).not.toThrow();
  });

  it("refuses to check a signature with a secret that isn't set", async () => {
    const unset: string | undefined = undefined;
    await expect(verifyWebhook("{}", {}, { secret: unset })).rejects.toThrow(/secret isn't set/);
  });

  it("sends one value for each of its own headers, whatever case the user's headers use", async () => {
    const { url, received } = await receiver();
    const audit = setup(url, {
      headers: {
        "Content-Type": "text/plain",
        "Opentrail-Attempt": "9",
        "Webhook-Id": "forged",
        "WEBHOOK-SIGNATURE": "v1,forged",
        "X-Key": "k",
      },
    });
    await audit.log({ action: "invoice.created" });
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 1 });
    const headers = received[0]?.headers ?? {};
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["opentrail-attempt"]).toBe("1");
    expect(headers["x-key"]).toBe("k");
    expect(headers["webhook-id"]).not.toBe("forged");
    expect(headers["webhook-signature"]).not.toContain("forged");
    expect(await verifyWebhook(received[0]?.body ?? "", headers, { secret: SECRET })).not.toBeNull();
  });

  it("treats any non-2xx answer as a failure and sends the batch again later", async () => {
    const { url, received } = await receiver([503, 500]);
    const audit = setup(url);
    await audit.log({ action: "invoice.created" });

    const first = await audit.deliver();
    expect(first.sinks[0]?.error).toBeInstanceOf(Error);
    expect(String(first.sinks[0]?.error)).toContain("503");
    await audit.deliver();
    const third = await audit.deliver();
    expect(third.sinks[0]).toMatchObject({ sent: 1, caughtUp: true });
    expect(received.map((r) => r.headers["opentrail-attempt"])).toEqual(["1", "2", "3"]);
    const ids = received.map((r) => (JSON.parse(r.body) as WebhookPayload).events[0]?.id);
    expect(new Set(ids).size).toBe(1);
    // The batch keeps its webhook-id, so the receiver can tell it was sent again.
    expect(new Set(received.map((r) => r.headers["webhook-id"])).size).toBe(1);
  });

  it("sends smaller batches after the receiver answers 413 to one but takes its halves", async () => {
    const sizes: number[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        const n = (JSON.parse(body) as WebhookPayload).events.length;
        sizes.push(n);
        res.statusCode = n > 2 ? 413 : 200;
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    servers.push(server);
    const audit = setup(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { batchSize: 4 });
    for (let i = 0; i < 8; i++) await audit.log({ action: "invoice.created" });
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 8, caughtUp: true });
    // The first batch of 4 is refused and its halves taken; the rest go 2 at a time.
    expect(sizes).toEqual([4, 2, 2, 2, 2]);
  });

  it("catches up after the receiver was unreachable", async () => {
    const audit = setup("http://127.0.0.1:9/never", { timeout: "1s" });
    await audit.log({ action: "invoice.created" });
    expect((await audit.deliver()).sinks[0]?.error).toBeDefined();
    // The receiver comes back at a new address; the sink's mark didn't move, so nothing is lost.
    const { url, received } = await receiver();
    const back = opentrail({
      database: (audit.options as { database: ReturnType<typeof memoryAdapter> }).database,
      plugins: [webhookSink({ url, secret: SECRET })],
      logger: { warn: () => {} },
    });
    expect((await back.deliver({ force: true })).sinks[0]).toMatchObject({ sent: 1, caughtUp: true });
    expect(received).toHaveLength(1);
  });

  it("gives up on a slow receiver after the timeout", async () => {
    const server = createServer(() => {});
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    servers.push(server);
    const audit = setup(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { timeout: 200 });
    await audit.log({ action: "invoice.created" });
    const report = await audit.deliver();
    expect(report.sinks[0]?.error).toBeDefined();
    server.closeAllConnections();
  });

  it("checks its options", () => {
    expect(() => webhookSink({ url: "ftp://x" })).toThrow("http or https URL");
    expect(() => webhookSink({ url: "https://x", secret: "short" })).toThrow("whsec_ and at least 24 bytes");
    // A plain secret, as older versions took, isn't a Standard Webhooks secret.
    expect(() => webhookSink({ url: "https://x", secret: "webhook-secret-that-is-at-least-32-chars" })).toThrow(
      "Standard Webhooks secret",
    );
    expect(() => webhookSink({ url: "https://x", secret: [] })).toThrow("needs a secret");
    expect(generateWebhookSecret()).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    expect(generateWebhookSecret()).not.toBe(generateWebhookSecret());
    expect(() => webhookSink({ url: "https://x", secret: generateWebhookSecret() })).not.toThrow();
    expect(() => webhookSink({ url: "https://x", timeout: "soon" as never })).toThrow();
  });

  it("sends events in the format it is given", async () => {
    const { url, received } = await receiver();
    const audit = setup(url, { format: cloudEvents({ source: "/billing" }) });
    await audit.log({ action: "invoice.created", target: { type: "invoice", id: "1" } });
    await audit.deliver();
    const payload = await verifyWebhook<CloudEvent>(received[0]?.body ?? "", received[0]?.headers ?? {}, {
      secret: SECRET,
    });
    expect(payload?.events[0]).toMatchObject({
      specversion: "1.0",
      type: "opentrail.invoice.created",
      source: "/billing",
    });
  });
});

describe("verifyWebhook", () => {
  const body = JSON.stringify({ events: [] });
  const id = "msg_1";

  it("accepts a fresh signature, from any secret in a rotation", async () => {
    const headers = await signWebhook({ id, body, secret: SECRET });
    expect(await verifyWebhook(body, headers, { secret: SECRET })).toEqual({ id, events: [] });
    expect(await verifyWebhook(body, headers, { secret: [OTHER, SECRET] })).toEqual({ id, events: [] });
    // While the secret changes, the sender signs with both, so a receiver may use either.
    const both = await signWebhook({ id, body, secret: [SECRET, OTHER] });
    expect(both["webhook-signature"].split(" ")).toHaveLength(2);
    expect(await verifyWebhook(body, both, { secret: OTHER })).toEqual({ id, events: [] });
    // A fetch handler's Headers, and header names in any case.
    expect(await verifyWebhook(body, new Headers(headers), { secret: SECRET })).toEqual({ id, events: [] });
    const upper = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toUpperCase(), v]));
    expect(await verifyWebhook(body, upper, { secret: SECRET })).toEqual({ id, events: [] });
  });

  it("refuses a changed body, id or time, a wrong secret, an old or future signature, or bad headers", async () => {
    const headers = await signWebhook({ id, body, secret: SECRET });
    const t = Number(headers["webhook-timestamp"]);
    expect(await verifyWebhook(`${body} `, headers, { secret: SECRET })).toBeNull();
    expect(await verifyWebhook(body, { ...headers, "webhook-id": "msg_2" }, { secret: SECRET })).toBeNull();
    expect(
      await verifyWebhook(body, { ...headers, "webhook-timestamp": String(t - 1) }, { secret: SECRET }),
    ).toBeNull();
    expect(await verifyWebhook(body, headers, { secret: OTHER })).toBeNull();
    const old = await signWebhook({ id, body, secret: SECRET, at: new Date(Date.now() - 10 * 60_000) });
    expect(await verifyWebhook(body, old, { secret: SECRET })).toBeNull();
    expect(await verifyWebhook(body, old, { secret: SECRET, tolerance: "1h" })).not.toBeNull();
    const ahead = await signWebhook({ id, body, secret: SECRET, at: new Date(Date.now() + 10 * 60_000) });
    expect(await verifyWebhook(body, ahead, { secret: SECRET })).toBeNull();
    expect(await verifyWebhook(body, {}, { secret: SECRET })).toBeNull();
    for (const signature of ["v1,zz", "", "v1", headers["webhook-signature"].replace("v1,", "v2,")]) {
      expect(await verifyWebhook(body, { ...headers, "webhook-signature": signature }, { secret: SECRET })).toBeNull();
    }
    const notJson = await signWebhook({ id, body: "not json", secret: SECRET });
    expect(await verifyWebhook("not json", notJson, { secret: SECRET })).toBeNull();
    // One header, as older versions took it, is refused with a hint.
    await expect(verifyWebhook(body, headers["webhook-signature"] as never, { secret: SECRET })).rejects.toThrow(
      "request's headers",
    );
  });

  it("signs as Standard Webhooks does, and checks a request signed as the spec says", async () => {
    // The example in the Standard Webhooks reference libraries' tests.
    expect(
      await signWebhook({
        id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
        body: '{"test": 2432232314}',
        secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
        at: new Date(1614265330 * 1000),
      }),
    ).toEqual({
      "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
      "webhook-timestamp": "1614265330",
      "webhook-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
    });
    // Signed by hand, next to a signature that doesn't match, with the secret given
    // without its prefix, as Standard Webhooks libraries also take it.
    const t = String(Math.floor(Date.now() / 1000));
    const mac = createHmac("sha256", Buffer.from("MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "base64"))
      .update(`msg_2.${t}.${body}`)
      .digest("base64");
    const headers = {
      "webhook-id": "msg_2",
      "webhook-timestamp": t,
      "webhook-signature": `v1,${"A".repeat(43)}= v1,${mac}`,
    };
    expect(await verifyWebhook(body, headers, { secret: "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw" })).toEqual({
      id: "msg_2",
      events: [],
    });
  });
});
