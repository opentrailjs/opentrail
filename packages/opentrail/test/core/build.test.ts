import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { datadogSink } from "../../src/datadog";
import { opentrail } from "../../src/opentrail";
import type { OpentrailPlugin } from "../../src/plugin";
import { s3Sink, s3Writer } from "../../src/s3";
import { splunkSink } from "../../src/splunk";
import type { AuditEvent } from "../../src/types";
import { webhookSink } from "../../src/webhook";

// What `process.env.X!` gives on a machine without the variable. GitHub Actions gives "" for a secret it doesn't have.
const missing = undefined as unknown as string;
const url = "https://siem.example.com/audit";
const credentials = { accessKeyId: "a", secretAccessKey: "b" };

const sinks: Record<string, [string, (value: string) => OpentrailPlugin]> = {
  "webhookSink() secret": ["webhook", (secret) => webhookSink({ url, secret })],
  "webhookSink() url": ["webhook", (at) => webhookSink({ url: at })],
  "datadogSink() apiKey": ["datadog", (apiKey) => datadogSink({ apiKey })],
  "splunkSink() token": ["splunk", (token) => splunkSink({ url, token })],
  "splunkSink() url": ["splunk", (at) => splunkSink({ url: at, token: "t" })],
  "S3 bucket": ["s3", (bucket) => s3Sink({ bucket, region: "eu-west-1", credentials })],
  "S3 region": ["s3", (region) => s3Sink({ bucket: "audit", region, credentials })],
  "S3 credentials.secretAccessKey": [
    "s3",
    (secretAccessKey) =>
      s3Sink({ bucket: "audit", region: "eu-west-1", credentials: { accessKeyId: "a", secretAccessKey } }),
  ],
};

describe("an option whose environment variable is missing", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  beforeEach(() => warn.mockClear());
  afterEach(() => vi.unstubAllEnvs());

  describe.each(Object.entries(sinks))("%s", (name, [id, make]) => {
    it.each([missing, ""])("stops the app: %j", (value) => {
      expect(() => make(value)).toThrow(`${name} isn't set. Is its environment variable missing?`);
      expect(warn).not.toHaveBeenCalled();
    });

    it.each([missing, ""])("doesn't stop next build: %j", async (value) => {
      vi.stubEnv("NEXT_PHASE", "phase-production-build");
      const plugin = make(value);
      expect(plugin.id).toBe(id);
      // Should anything be sent while the site is built, it fails and stays for the app to send.
      const event = { id: "e1", occurredAt: new Date() } as AuditEvent;
      await expect(plugin.sink?.send([event], undefined as never)).rejects.toThrow(`${name} isn't set`);
    });
  });

  it("is said once in the build's output", () => {
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    const make = () => webhookSink({ id: "once", url, secret: missing });
    make();
    warn.mockClear();
    datadogSink({ site: "datadoghq.eu", apiKey: missing });
    make();
    expect(warn.mock.calls.flat().filter((m) => String(m).includes("webhookSink() secret"))).toHaveLength(0);
  });

  it("doesn't hide another mistake from the build", () => {
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    expect(() => webhookSink({ url: "ftp://siem.example.com" })).toThrow("needs an http or https URL");
    expect(() => datadogSink({ apiKey: "k", batchSize: 0 })).toThrow("batchSize");
    expect(() => webhookSink({ url, secret: "too-short" })).toThrow("Standard Webhooks secret");
    expect(() => opentrail({ database: memoryAdapter(), secret: "too-short" })).toThrow("at least 32 characters");
  });

  it("doesn't stop next build for a redaction that hashes, and stores nothing without the hash", async () => {
    const database = memoryAdapter();
    const make = () =>
      opentrail({ database, onError: "throw", redact: { tables: { user: [{ key: "salary", mode: "hash" }] } } });
    expect(make).toThrow('redact with mode "hash" needs the secret option or OPENTRAIL_SECRET');
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    const audit = make();
    await expect(audit.log({ action: "user.updated", metadata: { salary: 1 } })).rejects.toThrow("OPENTRAIL_SECRET");
    expect((await database.query({ limit: 10 })).events).toEqual([]);
  });

  it("leaves a writer for S3 that says why it can't write", async () => {
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    const writer = s3Writer({ bucket: missing, region: "eu-west-1", credentials });
    await expect(writer.put("k", "{}", "application/json")).rejects.toThrow("S3 bucket isn't set");
  });

  it("stops checkpoints and personal data in the app, and not in next build", async () => {
    const options = { onError: "throw" as const };
    const checkpoints = () => opentrail({ ...options, database: memoryAdapter(), checkpoints: {} });
    const keyed = () => opentrail({ ...options, database: memoryAdapter(), checkpoints: { privateKey: missing } });
    const database = memoryAdapter();
    const personal = () => opentrail({ ...options, database, personalData: {} });
    const empty = () => opentrail({ ...options, database: memoryAdapter(), secret: "" });
    expect(checkpoints).toThrow("OPENTRAIL_SECRET");
    expect(keyed).toThrow("checkpoints.privateKey isn't set");
    expect(personal).toThrow("OPENTRAIL_SECRET");
    expect(empty).toThrow("secret isn't set");

    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    empty();
    await expect(checkpoints().checkpoint()).rejects.toThrow("OPENTRAIL_SECRET");
    await expect(keyed().checkpoint()).rejects.toThrow("checkpoints");
    // An event stored now would hold what personalData is there to encrypt.
    const audit = personal();
    const actor = { type: "user" as const, id: "u1", name: "Abebe" };
    await expect(audit.log({ action: "user.updated", actor })).rejects.toThrow("personalData");
    expect((await database.query({ limit: 10 })).events).toEqual([]);
  });
});
