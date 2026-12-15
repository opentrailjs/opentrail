import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { opentrail } from "../../src/opentrail";
import { type Duration, definePlugin } from "../../src/plugin";
import { CONTEXT_HEADER, parseTraceparent, readContextHeader } from "../../src/propagation";
import { requestContext } from "../../src/request";

const SECRET = "test-secret-that-is-at-least-32-characters";
const OTHER_SECRET = "another-secret-that-is-at-least-32-chars!";
const quiet = { warn: vi.fn() };

function setup(opts: { secret?: string | string[]; maxAge?: Duration; ip?: "full" | "truncate" | "off" } = {}) {
  const database = memoryAdapter();
  const logger = { warn: vi.fn() };
  const audit = opentrail({
    database,
    contextSecret: opts.secret ?? SECRET,
    ...(opts.maxAge === undefined ? {} : { contextMaxAge: opts.maxAge }),
    ...(opts.ip === undefined ? {} : { ip: opts.ip }),
    logger,
  });
  return { audit, database, logger };
}

const abebe = { type: "user" as const, id: "user_1", name: "Abebe" };

async function headersFrom(audit: ReturnType<typeof setup>["audit"]) {
  return audit.withContext(
    { actor: abebe, organizationId: "org_1", requestId: "req_1", traceId: "a".repeat(32), ip: "203.0.113.7" },
    () => audit.contextHeaders(),
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe("context headers", () => {
  it("carries actor, organization, request id, trace id and IP to a worker", async () => {
    const { audit } = setup();
    const headers = await headersFrom(audit);
    expect(Object.keys(headers)).toEqual([CONTEXT_HEADER]);

    const event = await audit.withHeaders(headers, () => audit.log({ action: "invoice.paid" }), {
      source: "queue:invoice-jobs",
    });
    expect(event).toMatchObject({
      actor: abebe,
      organizationId: "org_1",
      context: {
        requestId: "req_1",
        traceId: "a".repeat(32),
        ip: "203.0.113.7",
        source: "queue:invoice-jobs",
        contextHeader: "verified",
      },
    });
    expect(audit.context()).toBeUndefined();
  });

  it("returns what the function returns", async () => {
    const { audit } = setup();
    const headers = await headersFrom(audit);
    await expect(audit.withHeaders(headers, async () => 42)).resolves.toBe(42);
    expect(audit.withHeaders(headers, () => "sync")).toBeInstanceOf(Promise);
  });

  it("reads Kafka-style byte values and RabbitMQ-style mixed-case names", async () => {
    const { audit } = setup();
    const { [CONTEXT_HEADER]: value } = await headersFrom(audit);
    const kafka = { [CONTEXT_HEADER]: new TextEncoder().encode(value), other: "x" };
    const rabbit = { "Opentrail-Context": value };
    const fetchHeaders = new Headers({ [CONTEXT_HEADER]: value });
    for (const h of [kafka, rabbit, fetchHeaders, { [CONTEXT_HEADER]: [value] }]) {
      const e = await audit.withHeaders(h, () => audit.log({ action: "invoice.paid" }));
      expect(e?.actor.id).toBe("user_1");
    }
  });

  it("stays small", async () => {
    const { audit } = setup();
    const headers = await headersFrom(audit);
    expect(headers[CONTEXT_HEADER].length).toBeLessThan(1024);
  });

  it("refuses a changed header and uses the system actor", async () => {
    const { audit, logger } = setup();
    const value = (await headersFrom(audit))[CONTEXT_HEADER];
    const [v, body, mac] = value.split(".");
    const forgedBody = btoa(JSON.stringify({ iat: Math.floor(Date.now() / 1000), a: { type: "user", id: "admin" } }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    // Change the signature's first character: it always changes the bytes, unlike its last ones.
    const tampered = [
      `${v}.${forgedBody}.${mac}`,
      `${v}.${body}.${mac?.startsWith("A") ? "B" : "A"}${mac?.slice(1)}`,
      "v1.garbage",
      "nonsense",
      "",
    ];
    for (const t of tampered) {
      const e = await audit.withHeaders({ [CONTEXT_HEADER]: t }, () => audit.log({ action: "invoice.paid" }));
      expect(e?.actor).toEqual({ type: "system", id: "system" });
      expect(e?.organizationId).toBeUndefined();
      expect(e?.context?.contextHeader).toBe("invalid");
    }
    expect(logger.warn).toHaveBeenCalled();
  });

  it("does not let an outer actor stand in for a refused header", async () => {
    const { audit } = setup();
    const e = await audit.withContext({ actor: abebe }, () =>
      audit.withHeaders({ [CONTEXT_HEADER]: "v1.x.y" }, () => audit.log({ action: "invoice.paid" })),
    );
    expect(e?.actor.id).toBe("system");
  });

  it("replaces the outer context with a verified header, which fills in nothing from outside", async () => {
    const { audit } = setup();
    const outer = { actor: abebe, organizationId: "org_outer", ip: "198.51.100.1", requestId: "req_outer" };
    // Signed with no actor or organization at all.
    const bare = await audit.contextHeaders();
    const e = await audit.withContext(outer, () =>
      audit.withHeaders(bare, () => audit.log({ action: "invoice.paid" })),
    );
    expect(e?.actor.id).toBe("system");
    expect(e?.organizationId).toBeUndefined();
    expect(e?.context?.ip).toBeUndefined();
    expect(e?.context?.requestId).toBeUndefined();
    expect(e?.context?.contextHeader).toBe("verified");
  });

  it("does not let the outer organization, IP or request id stand in for a refused header", async () => {
    const { audit } = setup();
    const outer = {
      actor: abebe,
      organizationId: "org_outer",
      ip: "198.51.100.1",
      requestId: "req_outer",
      source: "api",
    };
    const e = await audit.withContext(outer, () =>
      audit.withHeaders({ [CONTEXT_HEADER]: "v1.x.y" }, () => audit.log({ action: "invoice.paid" })),
    );
    expect(e?.actor.id).toBe("system");
    expect(e?.organizationId).toBeUndefined();
    expect(e?.context).toMatchObject({ contextHeader: "invalid", source: "api" });
    expect(e?.context?.ip).toBeUndefined();
    expect(e?.context?.requestId).toBeUndefined();
  });

  it("keeps the outer context when there is no header", async () => {
    const { audit } = setup();
    const e = await audit.withContext({ actor: abebe, organizationId: "org_outer" }, () =>
      audit.withHeaders({}, () => audit.log({ action: "invoice.paid" })),
    );
    expect(e).toMatchObject({ actor: abebe, organizationId: "org_outer" });
  });

  it("refuses a header signed with another secret", async () => {
    const sender = setup({ secret: OTHER_SECRET }).audit;
    const { audit } = setup();
    const headers = await headersFrom(sender);
    const e = await audit.withHeaders(headers, () => audit.log({ action: "invoice.paid" }));
    expect(e?.context?.contextHeader).toBe("invalid");
  });

  it("accepts an older secret while it is still listed", async () => {
    const sender = setup({ secret: OTHER_SECRET }).audit;
    const { audit } = setup({ secret: [SECRET, OTHER_SECRET] });
    const e = await audit.withHeaders(await headersFrom(sender), () => audit.log({ action: "invoice.paid" }));
    expect(e?.actor.id).toBe("user_1");
  });

  it("refuses an expired header", async () => {
    const { audit } = setup({ maxAge: "60s" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-12T10:00:00Z"));
    const headers = await headersFrom(audit);
    vi.setSystemTime(new Date("2026-12-12T10:01:30Z"));
    const e = await audit.withHeaders(headers, () => audit.log({ action: "invoice.paid" }));
    expect(e?.actor.id).toBe("system");
    expect(e?.context?.contextHeader).toBe("expired");
  });

  it("refuses a header dated in the future", async () => {
    const { audit } = setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-12T10:10:00Z"));
    const headers = await headersFrom(audit);
    vi.setSystemTime(new Date("2026-12-12T10:00:00Z"));
    const e = await audit.withHeaders(headers, () => audit.log({ action: "invoice.paid" }));
    expect(e?.context?.contextHeader).toBe("invalid");
  });

  it("starts a new trace when there is no header", async () => {
    const { audit } = setup();
    const [a, b] = await audit.withHeaders({}, async () => [
      await audit.log({ action: "invoice.paid" }),
      await audit.log({ action: "invoice.sent" }),
    ]);
    expect(a?.actor.id).toBe("system");
    expect(a?.context?.contextHeader).toBeUndefined();
    expect(a?.context?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(b?.context?.traceId).toBe(a?.context?.traceId);
  });

  it("keeps the IP out of the header when IPs are off, and truncates it when asked", async () => {
    for (const [ip, expected] of [
      ["off", undefined],
      ["truncate", "203.0.113.0"],
    ] as const) {
      const { audit } = setup({ ip });
      const headers = await headersFrom(audit);
      const payload = JSON.parse(
        atob((headers[CONTEXT_HEADER].split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/")),
      );
      expect(payload.ip).toBe(expected);
    }
  });

  it("gives the request's trace id to the job it queues", async () => {
    const { audit } = setup();
    const req = new Request("https://app.example/api", {
      headers: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
    });
    const { apiEvent, headers } = await audit.withContext({ ...requestContext(req), actor: abebe }, async () => ({
      apiEvent: await audit.log({ action: "invoice.payment_requested" }),
      headers: await audit.contextHeaders(),
    }));
    const jobEvent = await audit.withHeaders(headers, () => audit.log({ action: "invoice.paid" }));
    expect(apiEvent?.context?.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(jobEvent?.context?.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
  });
});

describe("contextSecret", () => {
  it("is required by contextHeaders and withHeaders", async () => {
    const audit = opentrail({ database: memoryAdapter(), logger: quiet });
    await expect(audit.contextHeaders()).rejects.toMatchObject({ code: "CONFIG" });
    await expect(audit.withHeaders({}, () => 1)).rejects.toMatchObject({ code: "CONFIG" });
  });

  it("must be long enough", () => {
    expect(() => opentrail({ database: memoryAdapter(), contextSecret: "short" })).toThrow(/at least 32/);
    expect(() => opentrail({ database: memoryAdapter(), contextSecret: [] })).toThrow(/empty/);
    expect(() => opentrail({ database: memoryAdapter(), contextSecret: SECRET, contextMaxAge: 0 })).toThrow(
      /contextMaxAge/,
    );
    expect(() =>
      opentrail({ database: memoryAdapter(), contextSecret: SECRET, contextMaxAge: "1 week" as "7d" }),
    ).toThrow(/contextMaxAge/);
    expect(() => opentrail({ database: memoryAdapter(), contextSecret: SECRET, contextMaxAge: "14d" })).not.toThrow();
  });
});

describe("parseTraceparent", () => {
  it.each([
    ["00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", "4bf92f3577b34da6a3ce929d0e0e4736"],
    ["00-00000000000000000000000000000000-00f067aa0ba902b7-01", undefined],
    ["00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01", undefined],
    ["ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", undefined],
    ["00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01", undefined],
    ["not a header", undefined],
    [null, undefined],
  ])("%s", (input, expected) => {
    expect(parseTraceparent(input)).toBe(expected);
  });
});

describe("readContextHeader", () => {
  it("returns undefined when there are no headers", () => {
    expect(readContextHeader(undefined)).toBeUndefined();
    expect(readContextHeader({ other: "x" })).toBeUndefined();
  });
});

describe("definePlugin", () => {
  it("returns the plugin unchanged, with its types", async () => {
    const plugin = definePlugin({
      id: "region",
      hooks: { before: (event) => ({ ...event, metadata: { ...event.metadata, region: "eu" } }) },
    });
    expect(plugin.id).toBe("region");
    const audit = opentrail({ database: memoryAdapter(), plugins: [plugin] });
    const e = await audit.log({ action: "invoice.paid" });
    expect(e?.metadata).toEqual({ region: "eu" });
  });
});
