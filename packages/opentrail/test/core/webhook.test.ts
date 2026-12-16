import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { type CloudEvent, cloudEvents } from "../../src/formats";
import { opentrail } from "../../src/opentrail";
import { SIGNATURE_HEADER, signWebhook, verifyWebhook, type WebhookPayload, webhookSink } from "../../src/webhook";

const SECRET = "webhook-secret-that-is-at-least-32-chars";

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
      const p = await verifyWebhook(r.body, r.headers[SIGNATURE_HEADER] as string, { secret: SECRET });
      expect(p).not.toBeNull();
      payloads.push(p as WebhookPayload);
    }
    const events = payloads.flatMap((p) => p.events);
    expect(events.map((e) => e.action)).toEqual(["invoice.created", "invoice.paid", "invoice.sent"]);
    expect(typeof events[0]?.occurredAt).toBe("string");
  });

  it("sends one value for each of its own headers, whatever case the user's headers use", async () => {
    const { url, received } = await receiver();
    const audit = setup(url, {
      headers: {
        "Content-Type": "text/plain",
        "Opentrail-Attempt": "9",
        "OPENTRAIL-SIGNATURE": "forged",
        "X-Key": "k",
      },
    });
    await audit.log({ action: "invoice.created" });
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 1 });
    const headers = received[0]?.headers ?? {};
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["opentrail-attempt"]).toBe("1");
    expect(headers["x-key"]).toBe("k");
    expect(
      await verifyWebhook(received[0]?.body ?? "", headers[SIGNATURE_HEADER] as string, { secret: SECRET }),
    ).not.toBeNull();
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
    expect(() => webhookSink({ url: "https://x", secret: "short" })).toThrow("at least 32");
    expect(() => webhookSink({ url: "https://x", timeout: "soon" as never })).toThrow();
  });

  it("sends events in the format it is given", async () => {
    const { url, received } = await receiver();
    const audit = setup(url, { format: cloudEvents({ source: "/billing" }) });
    await audit.log({ action: "invoice.created", target: { type: "invoice", id: "1" } });
    await audit.deliver();
    const payload = await verifyWebhook<CloudEvent>(
      received[0]?.body ?? "",
      received[0]?.headers[SIGNATURE_HEADER] as string,
      { secret: SECRET },
    );
    expect(payload?.events[0]).toMatchObject({
      specversion: "1.0",
      type: "opentrail.invoice.created",
      source: "/billing",
    });
  });
});

describe("verifyWebhook", () => {
  const body = JSON.stringify({ events: [] });

  it("accepts a fresh signature, from any secret in a rotation", async () => {
    const sig = await signWebhook(body, SECRET);
    expect(await verifyWebhook(body, sig, { secret: SECRET })).toEqual({ events: [] });
    expect(await verifyWebhook(body, sig, { secret: ["another-secret-that-is-32-characters!", SECRET] })).toEqual({
      events: [],
    });
  });

  it("refuses a changed body, a wrong secret, an old signature or a bad header", async () => {
    const sig = await signWebhook(body, SECRET);
    expect(await verifyWebhook(`${body} `, sig, { secret: SECRET })).toBeNull();
    expect(await verifyWebhook(body, sig, { secret: "another-secret-that-is-32-characters!" })).toBeNull();
    const old = await signWebhook(body, SECRET, new Date(Date.now() - 10 * 60_000));
    expect(await verifyWebhook(body, old, { secret: SECRET })).toBeNull();
    expect(await verifyWebhook(body, old, { secret: SECRET, tolerance: "1h" })).not.toBeNull();
    expect(await verifyWebhook(body, null, { secret: SECRET })).toBeNull();
    expect(await verifyWebhook(body, "t=1,v1=zz", { secret: SECRET })).toBeNull();
    expect(await verifyWebhook("not json", await signWebhook("not json", SECRET), { secret: SECRET })).toBeNull();
  });
});
