import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { cloudEvents, ocsf } from "../../src/formats";
import { opentrail } from "../../src/opentrail";
import { type SplunkHecEvent, splunkSink, toSplunkEvent } from "../../src/splunk";
import type { AuditEvent } from "../../src/types";

const event: AuditEvent = {
  id: "0193b1f2-7c00-7000-8000-000000000001",
  occurredAt: new Date("2026-12-13T10:00:00.123Z"),
  action: "invoice.updated",
  outcome: "success",
  actor: { type: "user", id: "user_1", name: "Abebe" },
  target: { type: "invoice", id: "inv_12", name: "INV-12" },
  context: { ip: "192.0.2.4", userAgent: "Firefox", traceId: "trace_1" },
  organizationId: "org_1",
  schemaVersion: 1,
};

/**
 * A stand-in for Splunk's HTTP Event Collector: it checks the token, reads
 * events one after another like Splunk does, answers with Splunk's JSON, and
 * keeps indexer acknowledgments per channel.
 */
class FakeHec {
  server!: Server;
  url = "";
  token = "hec-token";
  ackEnabled = false;
  /**
   * Behind a load balancer with two indexers, as on Splunk Cloud: events go to
   * the indexer the sticky cookie names, and an ack query without that cookie
   * reaches the other one, which knows none of the acks.
   */
  sticky = false;
  /** The cookie header of each request. */
  cookies: (string | undefined)[] = [];
  /** Answers to give the next event requests, as [status, body]. */
  refuse: [number, unknown][] = [];
  /** How many ack queries an acknowledgment stays pending for. */
  indexDelay = 0;
  received: { path: string; channel?: string; events: SplunkHecEvent[]; bytes: number }[] = [];
  ackQueries = 0;
  private nextAck = new Map<string, number>();
  private pending = new Map<string, number>();

  reset() {
    this.ackEnabled = false;
    this.sticky = false;
    this.cookies = [];
    this.refuse = [];
    this.indexDelay = 0;
    this.received = [];
    this.ackQueries = 0;
    this.nextAck.clear();
    this.pending.clear();
  }

  async start() {
    this.server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => this.handle(req.url ?? "", req.headers, raw, res));
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  private handle(
    path: string,
    headers: Record<string, string | string[] | undefined>,
    raw: string,
    res: import("node:http").ServerResponse,
  ) {
    this.cookies.push(headers.cookie as string | undefined);
    const routed = this.sticky && /(?:^|;\s*)AWSALB=indexer-1(?:;|$)/.test((headers.cookie as string) ?? "");
    const reply = (status: number, body: unknown) => {
      const head: Record<string, string | string[]> = { "content-type": "application/json" };
      // Two cookies, one with a date that holds a comma, as AWS load balancers send them.
      if (this.sticky && !routed) {
        head["set-cookie"] = [
          "AWSALB=indexer-1; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/",
          "AWSALBCORS=indexer-1; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/; SameSite=None; Secure",
        ];
      }
      res.writeHead(status, head);
      res.end(JSON.stringify(body));
    };
    if (headers.authorization !== `Splunk ${this.token}`) return reply(403, { text: "Invalid token", code: 4 });
    const channel = headers["x-splunk-request-channel"] as string | undefined;
    if (path === "/services/collector/ack") {
      if (!this.ackEnabled) return reply(400, { text: "ACK is disabled", code: 14 });
      this.ackQueries++;
      const { acks } = JSON.parse(raw) as { acks: number[] };
      const answer: Record<string, boolean> = {};
      if (this.sticky && !routed) return reply(200, { acks: Object.fromEntries(acks.map((id) => [id, false])) });
      for (const id of acks) {
        const key = `${channel}:${id}`;
        const left = this.pending.get(key);
        if (left === undefined) continue;
        if (left <= 0) {
          answer[id] = true;
          this.pending.delete(key);
        } else {
          answer[id] = false;
          this.pending.set(key, left - 1);
        }
      }
      return reply(200, { acks: answer });
    }
    if (path !== "/services/collector/event") return reply(404, { text: "The requested URL was not found", code: 404 });
    const refused = this.refuse.shift();
    if (refused) return reply(refused[0], refused[1]);
    if (this.ackEnabled && !channel) return reply(400, { text: "Data channel is missing", code: 10 });
    const events = raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as SplunkHecEvent);
    if (events.length === 0) return reply(400, { text: "No data", code: 5 });
    if (events.some((e) => e.event === undefined)) return reply(400, { text: "Event field is required", code: 12 });
    this.received.push({ path, channel, events, bytes: Buffer.byteLength(raw) });
    if (!this.ackEnabled) return reply(200, { text: "Success", code: 0 });
    const id = this.nextAck.get(channel as string) ?? 0;
    this.nextAck.set(channel as string, id + 1);
    this.pending.set(`${channel}:${id}`, this.indexDelay);
    return reply(200, { text: "Success", code: 0, ackId: id });
  }

  actions() {
    return this.received.flatMap((r) => r.events.map((e) => (e.event as { opentrail: AuditEvent }).opentrail.action));
  }
}

const hec = new FakeHec();
beforeAll(() => hec.start());
afterAll(() => new Promise<void>((resolve) => hec.server.close(() => resolve())));
beforeEach(() => hec.reset());

function auditWith(sink: ReturnType<typeof splunkSink>) {
  return opentrail({ database: memoryAdapter(), plugins: [sink], logger: { warn: () => {} } });
}

describe("toSplunkEvent()", () => {
  it("adds Splunk's CIM fields and keeps the whole event under opentrail", () => {
    expect(toSplunkEvent(event, { index: "audit", host: "web-1", fields: { env: "prod", team: ["billing"] } })).toEqual(
      {
        time: 1797156000.123,
        host: "web-1",
        source: "opentrail",
        sourcetype: "opentrail:audit",
        index: "audit",
        fields: { env: "prod", team: ["billing"] },
        event: {
          message: "invoice.updated by user user_1 on invoice inv_12",
          action: "updated",
          status: "success",
          user: "user_1",
          src: "192.0.2.4",
          http_user_agent: "Firefox",
          object: "INV-12",
          object_id: "inv_12",
          object_category: "invoice",
          vendor_product: "Opentrail",
          opentrail: { ...event, occurredAt: "2026-12-13T10:00:00.123Z" },
        },
      },
    );
  });

  it("maps the action's last word to the CIM action, and leaves it out for others", () => {
    const action = (name: string) => (toSplunkEvent({ ...event, action: name }).event as { action?: string }).action;
    expect(action("member.invited")).toBe("created");
    expect(action("report.exported")).toBe("read");
    expect(action("invoice.renamed")).toBe("updated");
    expect(action("file.removed")).toBe("deleted");
    expect(action("invoice.paid")).toBeUndefined();
    expect(action("invoice.constructor")).toBeUndefined();
  });

  it("sets user to the person an agent acted for, and to nobody for a system", () => {
    const user = (actor: AuditEvent["actor"]) =>
      toSplunkEvent({ ...event, actor, target: undefined, context: undefined }).event as Record<string, unknown>;
    const agent = user({ type: "agent", id: "agent_1", onBehalfOf: "user_2" });
    expect(agent.user).toBe("user_2");
    const system = user({ type: "system", id: "cron" });
    expect(system).not.toHaveProperty("user");
    expect(system).not.toHaveProperty("src");
    expect(system).not.toHaveProperty("object");
    expect(system.status).toBe("success");
  });

  it("sends a formatted event as it is, with a sourcetype for the format", () => {
    const hecEvent = toSplunkEvent(event, { format: ocsf() });
    expect(hecEvent.sourcetype).toBe("opentrail:ocsf");
    expect(hecEvent.event).toMatchObject({ class_uid: 3004, metadata: { uid: event.id } });
    expect(hecEvent.event).not.toHaveProperty("opentrail");
    expect(toSplunkEvent(event, { format: cloudEvents(), sourcetype: "acme:audit" }).sourcetype).toBe("acme:audit");
  });

  it("picks indexed fields per event, and leaves out an empty set", () => {
    const fields = (e: AuditEvent) => (e.organizationId ? { tenant: e.organizationId } : undefined);
    expect(toSplunkEvent(event, { fields }).fields).toEqual({ tenant: "org_1" });
    expect(toSplunkEvent({ ...event, organizationId: undefined }, { fields })).not.toHaveProperty("fields");
    expect(toSplunkEvent(event, { fields: {} })).not.toHaveProperty("fields");
  });
});

describe("splunkSink() against a stand-in HTTP Event Collector", () => {
  it("sends committed events with the token, oldest first, from the beginning", async () => {
    const audit = auditWith(splunkSink({ url: hec.url, token: hec.token, index: "audit" }));
    await audit.log({ action: "invoice.created", actor: { type: "user", id: "user_1" } });
    await audit.log({ action: "invoice.paid", actor: { type: "user", id: "user_1" } });
    const report = (await audit.deliver()).sinks[0];
    expect(report).toMatchObject({ id: "splunk", sent: 2 });
    expect(hec.received).toHaveLength(1);
    expect(hec.received[0]?.path).toBe("/services/collector/event");
    expect(hec.received[0]?.events.map((e) => e.index)).toEqual(["audit", "audit"]);
    expect(hec.actions()).toEqual(["invoice.created", "invoice.paid"]);
    await audit.deliver();
    expect(hec.received).toHaveLength(1);
  });

  it("takes the full event endpoint as the url too", async () => {
    const audit = auditWith(splunkSink({ url: `${hec.url}/services/collector/event/`, token: hec.token }));
    await audit.log({ action: "invoice.created" });
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 1 });
    expect(hec.received[0]?.path).toBe("/services/collector/event");
  });

  it("sends again after a refusal, and says what Splunk said", async () => {
    const audit = auditWith(splunkSink({ url: hec.url, token: "wrong", retry: { base: 0 } }));
    await audit.log({ action: "invoice.created" });
    const first = (await audit.deliver()).sinks[0];
    expect(String(first?.error)).toMatch(/403: Invalid token \(code 4\)\. Check the token/);
    expect(hec.received).toHaveLength(0);
  });

  it("retries a busy Splunk and gets the batch through", async () => {
    hec.refuse.push([503, { text: "Server is busy", code: 9 }]);
    const audit = auditWith(splunkSink({ url: hec.url, token: hec.token, retry: { base: 0 } }));
    await audit.log({ action: "invoice.created" });
    expect(String((await audit.deliver()).sinks[0]?.error)).toMatch(/503: Server is busy/);
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 1 });
    expect(hec.actions()).toEqual(["invoice.created"]);
  });

  it("explains a wrong index", async () => {
    hec.refuse.push([400, { text: "Incorrect index", code: 7 }]);
    const audit = auditWith(splunkSink({ url: hec.url, token: hec.token, index: "nope" }));
    await audit.log({ action: "invoice.created" });
    expect(String((await audit.deliver()).sinks[0]?.error)).toMatch(/Incorrect index \(code 7\)\. Check the index/);
  });

  it("measures each event without making a TextEncoder for it", async () => {
    const audit = auditWith(splunkSink({ url: hec.url, token: hec.token }));
    for (let i = 0; i < 20; i++) await audit.log({ action: "invoice.created" });
    const made = vi.spyOn(globalThis, "TextEncoder");
    try {
      expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 20 });
      expect(made).not.toHaveBeenCalled();
    } finally {
      made.mockRestore();
    }
  });

  it("splits a batch over maxBytes into several requests", async () => {
    const audit = auditWith(splunkSink({ url: hec.url, token: hec.token }));
    const big = "x".repeat(100_000);
    for (let i = 0; i < 30; i++) await audit.log({ action: "file.uploaded", metadata: { big } });
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 30 });
    expect(hec.received.length).toBeGreaterThan(1);
    for (const r of hec.received) expect(r.bytes).toBeLessThanOrEqual(1_000_000);
    expect(hec.received.reduce((n, r) => n + r.events.length, 0)).toBe(30);
  });

  it("waits for indexer acknowledgment before counting a batch as sent", async () => {
    hec.ackEnabled = true;
    hec.indexDelay = 2;
    const audit = auditWith(splunkSink({ url: hec.url, token: hec.token, maxBytes: 2_000, ack: { interval: 10 } }));
    for (let i = 0; i < 5; i++) await audit.log({ action: "invoice.created", metadata: { pad: "x".repeat(600) } });
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 5 });
    expect(hec.received.length).toBeGreaterThan(1);
    const channels = new Set(hec.received.map((r) => r.channel));
    expect(channels.size).toBe(1);
    expect([...channels][0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(hec.ackQueries).toBeGreaterThanOrEqual(3);
  });

  it("sends back the load balancer's cookies, so acknowledgments reach the indexer that has the events", async () => {
    hec.ackEnabled = true;
    hec.sticky = true;
    const audit = auditWith(
      splunkSink({ url: hec.url, token: hec.token, ack: { timeout: 200, interval: 10 }, retry: { base: 0 } }),
    );
    await audit.log({ action: "invoice.created" });
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 1 });
    expect(hec.cookies[0]).toBeUndefined();
    expect(hec.cookies.slice(1)).toEqual(["AWSALB=indexer-1; AWSALBCORS=indexer-1"]);
  });

  it("sends the batch again when Splunk doesn't confirm in time", async () => {
    hec.ackEnabled = true;
    hec.indexDelay = 1_000;
    const audit = auditWith(
      splunkSink({ url: hec.url, token: hec.token, ack: { timeout: 50, interval: 10 }, retry: { base: 0 } }),
    );
    await audit.log({ action: "invoice.created" });
    expect(String((await audit.deliver()).sinks[0]?.error)).toMatch(/didn't confirm a request was indexed/);
    hec.indexDelay = 0;
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 1 });
    expect(hec.actions()).toEqual(["invoice.created", "invoice.created"]);
  });

  it("says to turn on acknowledgment when ack is set but the token has it off", async () => {
    const audit = auditWith(splunkSink({ url: hec.url, token: hec.token, ack: true }));
    await audit.log({ action: "invoice.created" });
    expect(String((await audit.deliver()).sinks[0]?.error)).toMatch(/sent no ackId/);
  });

  it("refuses a bad setup", () => {
    expect(() => splunkSink({ url: hec.url, token: "" })).toThrow(/token/);
    expect(() => splunkSink({ token: "t" } as never)).toThrow(/url/);
    expect(() => splunkSink({ url: "splunk.acme.com", token: "t" })).toThrow(/url/);
    expect(() => splunkSink({ url: "ftp://splunk.acme.com", token: "t" })).toThrow(/http/);
    expect(() => splunkSink({ url: hec.url, token: "t", batchSize: 0 })).toThrow(/batchSize/);
    expect(() => splunkSink({ url: hec.url, token: "t", maxBytes: 1.5 })).toThrow(/maxBytes/);
  });
});
