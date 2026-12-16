import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { DATADOG_MAX_BYTES, type DatadogLog, datadogSink, toDatadogLog } from "../../src/datadog";
import { ocsf } from "../../src/formats";
import { opentrail } from "../../src/opentrail";
import type { AuditEvent } from "../../src/types";

const event: AuditEvent = {
  id: "0193b1f2-7c00-7000-8000-000000000001",
  occurredAt: new Date("2026-12-13T10:00:00.123Z"),
  action: "invoice.updated",
  outcome: "success",
  actor: { type: "user", id: "user_1", name: "Abebe" },
  target: { type: "invoice", id: "inv_12" },
  context: { ip: "192.0.2.4", userAgent: "Firefox", traceId: "trace_1" },
  organizationId: "org_1",
  schemaVersion: 1,
};

interface Request {
  url: string;
  headers: Record<string, string>;
  logs: DatadogLog[];
  bytes: number;
}

function fakeDatadog(statuses: number[] = []) {
  const requests: Request[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    const raw = init.body as ArrayBuffer | string;
    const text =
      headers["content-encoding"] === "gzip"
        ? gunzipSync(Buffer.from(raw as ArrayBuffer)).toString("utf8")
        : String(raw);
    requests.push({ url, headers, logs: JSON.parse(text), bytes: Buffer.byteLength(text) });
    return new Response(null, { status: statuses.shift() ?? 202 });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, requests };
}

function auditWith(sink: ReturnType<typeof datadogSink>) {
  return opentrail({ database: memoryAdapter(), plugins: [sink], logger: { warn: () => {} } });
}

describe("toDatadogLog()", () => {
  it("adds Datadog's standard attributes and keeps the whole event under opentrail", () => {
    expect(toDatadogLog(event, { service: "billing", hostname: "web-1", tags: ["env:prod", "team:billing"] })).toEqual({
      ddsource: "opentrail",
      service: "billing",
      ddtags: "env:prod,team:billing",
      hostname: "web-1",
      message: "invoice.updated by user user_1 on invoice inv_12",
      timestamp: 1797156000123,
      status: "info",
      evt: { name: "invoice.updated", outcome: "success" },
      usr: { id: "user_1", name: "Abebe" },
      network: { client: { ip: "192.0.2.4" } },
      http: { useragent: "Firefox" },
      opentrail: { ...event, occurredAt: "2026-12-13T10:00:00.123Z" },
    });
  });

  it("marks failures as warn, uses the person an agent acted for, and leaves out what's missing", () => {
    const log = toDatadogLog({
      ...event,
      outcome: "failure",
      actor: { type: "agent", id: "agent_1", name: "Helper", onBehalfOf: "user_9" },
      target: undefined,
      context: undefined,
    });
    expect(log.status).toBe("warn");
    expect(log.evt.outcome).toBe("failure");
    expect(log.usr).toEqual({ id: "user_9" });
    expect(log.message).toBe("invoice.updated by agent agent_1");
    expect(log).not.toHaveProperty("network");
    expect(log).not.toHaveProperty("http");
    expect(log).not.toHaveProperty("ddtags");
    expect(toDatadogLog({ ...event, actor: { type: "system", id: "cron" } })).not.toHaveProperty("usr");
  });

  it("puts a formatted event under the format's id", () => {
    const log = toDatadogLog(event, { format: ocsf() });
    expect(log).not.toHaveProperty("opentrail");
    expect(log.ocsf).toMatchObject({ class_uid: 3004, activity_id: 3 });
  });
});

describe("datadogSink()", () => {
  it("posts gzipped logs to the site's intake with the API key", async () => {
    const { fetch, requests } = fakeDatadog();
    const audit = auditWith(datadogSink({ apiKey: "dd-key", site: "datadoghq.eu", startFrom: "beginning", fetch }));
    await audit.log({ action: "invoice.created", target: { type: "invoice", id: "inv_1" } });
    await audit.log({ action: "invoice.paid", target: { type: "invoice", id: "inv_1" } });
    const report = (await audit.deliver()).sinks[0];
    expect(report).toMatchObject({ sent: 2, caughtUp: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://http-intake.logs.datadoghq.eu/api/v2/logs");
    expect(requests[0]?.headers).toMatchObject({
      "content-type": "application/json",
      "content-encoding": "gzip",
      "dd-api-key": "dd-key",
    });
    expect(requests[0]?.logs.map((l) => l.evt.name)).toEqual(["invoice.created", "invoice.paid"]);
  });

  it("starts from now by default, since Datadog drops logs over 18 hours old", async () => {
    const { fetch, requests } = fakeDatadog();
    const database = memoryAdapter();
    const before = opentrail({ database, logger: { warn: () => {} } });
    await before.log({ action: "invoice.created" });
    const audit = opentrail({
      database,
      plugins: [datadogSink({ apiKey: "k", fetch })],
      logger: { warn: () => {} },
    });
    await audit.deliver();
    await audit.log({ action: "invoice.paid" });
    await audit.deliver();
    expect(requests.flatMap((r) => r.logs.map((l) => l.evt.name))).toEqual(["invoice.paid"]);
  });

  it("sends again after a refusal, and says to check the key on a 403", async () => {
    const { fetch, requests } = fakeDatadog([403, 202]);
    const audit = auditWith(
      datadogSink({ apiKey: "bad", startFrom: "beginning", compress: false, fetch, retry: { base: 0 } }),
    );
    await audit.log({ action: "invoice.created" });
    const first = (await audit.deliver()).sinks[0];
    expect(String(first?.error)).toMatch(/403.*API key/);
    const second = (await audit.deliver()).sinks[0];
    expect(second).toMatchObject({ sent: 1 });
    expect(requests.map((r) => r.logs[0]?.evt.name)).toEqual(["invoice.created", "invoice.created"]);
    expect(requests[0]?.headers).not.toHaveProperty("content-encoding");
  });

  it("splits a batch over 5 MB into several requests", async () => {
    const { fetch, requests } = fakeDatadog();
    const audit = auditWith(datadogSink({ apiKey: "k", startFrom: "beginning", compress: false, fetch }));
    const big = "x".repeat(400_000);
    for (let i = 0; i < 30; i++) await audit.log({ action: "file.uploaded", metadata: { big } });
    const report = (await audit.deliver()).sinks[0];
    expect(report).toMatchObject({ sent: 30 });
    expect(requests.length).toBeGreaterThan(1);
    for (const r of requests) expect(r.bytes).toBeLessThanOrEqual(DATADOG_MAX_BYTES);
    expect(requests.reduce((n, r) => n + r.logs.length, 0)).toBe(30);
  });

  it("measures each log without making a TextEncoder for it", async () => {
    const { fetch } = fakeDatadog();
    const audit = auditWith(datadogSink({ apiKey: "k", startFrom: "beginning", compress: false, fetch }));
    for (let i = 0; i < 20; i++) await audit.log({ action: "invoice.created" });
    const made = vi.spyOn(globalThis, "TextEncoder");
    try {
      expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 20 });
      expect(made).not.toHaveBeenCalled();
    } finally {
      made.mockRestore();
    }
  });

  it("sends to a url instead of the site, such as a proxy", async () => {
    const { fetch, requests } = fakeDatadog();
    const audit = auditWith(
      datadogSink({ apiKey: "k", url: "http://localhost:8126/logs", startFrom: "beginning", fetch }),
    );
    await audit.log({ action: "invoice.created" });
    await audit.deliver();
    expect(requests[0]?.url).toBe("http://localhost:8126/logs");
  });

  it("refuses a bad setup", () => {
    expect(() => datadogSink({ apiKey: "" })).toThrow(/apiKey/);
    expect(() => datadogSink({ apiKey: "k", site: "https://datadoghq.com" })).toThrow(/site/);
    expect(() => datadogSink({ apiKey: "k", batchSize: 5000 })).toThrow(/batchSize/);
    expect(() => datadogSink({ apiKey: "k", url: "ftp://x" })).toThrow(/http/);
  });
});
