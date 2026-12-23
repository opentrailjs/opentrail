import { describe, expect, it } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { opentrailHono } from "../../src/hono";
import { withOpentrail } from "../../src/next";
import { opentrail } from "../../src/opentrail";
import { requestContext, truncateIp } from "../../src/request";

function request(headers: Record<string, string> = {}) {
  return new Request("https://app.example/api/invoices", { method: "POST", headers });
}

describe("requestContext", () => {
  it("reads IP, user agent and request id", () => {
    const ctx = requestContext(
      request({ "x-forwarded-for": "198.51.100.9, 203.0.113.7", "user-agent": "test", "x-request-id": "r1" }),
    );
    expect(ctx).toEqual({ ip: "203.0.113.7", userAgent: "test", requestId: "r1", traceId: expect.any(String) });
  });

  it("takes the trace id from traceparent, or makes one", () => {
    const traced = requestContext(request({ traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" }));
    expect(traced.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(requestContext(request({ traceparent: "broken" })).traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it("takes the forwarded entry the app's own proxy added, not the one the client sent", () => {
    // The client claims 1.1.1.1; the proxy appends the address it saw.
    const spoofed = request({ "x-forwarded-for": "1.1.1.1, 203.0.113.7", "cf-connecting-ip": "1.1.1.1" });
    expect(requestContext(spoofed).ip).toBe("203.0.113.7");
    const twoProxies = request({ "x-forwarded-for": "1.1.1.1, 203.0.113.7, 10.0.0.2" });
    expect(requestContext(twoProxies, { clientIp: { hops: 2 } }).ip).toBe("203.0.113.7");
    expect(requestContext(request({ "x-forwarded-for": "10.0.0.2" }), { clientIp: { hops: 2 } }).ip).toBeUndefined();
    expect(requestContext(request({ "x-real-ip": "203.0.113.7" })).ip).toBe("203.0.113.7");
  });

  it("reads a named header or a function only when asked", () => {
    const cf = request({ "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": "1.1.1.1", "x-real-ip": "1.1.1.1" });
    expect(requestContext(cf, { clientIp: { header: "cf-connecting-ip" } }).ip).toBe("198.51.100.1");
    expect(requestContext(request({ "x-real-ip": "1.1.1.1" }), { clientIp: { header: "cf-connecting-ip" } }).ip).toBe(
      undefined,
    );
    expect(requestContext(cf, { clientIp: (h) => h.get("cf-connecting-ip") }).ip).toBe("198.51.100.1");
    expect(() => requestContext(cf, { clientIp: { hops: 0 } })).toThrow(/hops/);
  });

  it("keeps only something that is an IP address, without port or brackets", () => {
    const ip = (value: string) => requestContext(request({ "x-forwarded-for": value })).ip;
    expect(ip("203.0.113.7:5678")).toBe("203.0.113.7");
    expect(ip("[2001:db8::1]:443")).toBe("2001:db8::1");
    expect(ip("::ffff:203.0.113.7")).toBe("::ffff:203.0.113.7");
    for (const bad of ["unknown", "<script>", "999.1.1.1", "1.2.3", "2001:db8::1::2", "12345::1", "", "1.2.3.4, "]) {
      expect(ip(bad), bad).toBeUndefined();
    }
  });

  it("caps the request id and user agent, and makes a request id when none is usable", () => {
    const ctx = requestContext(request({ "x-request-id": "r".repeat(129), "user-agent": "u".repeat(600) }));
    expect(ctx.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(ctx.userAgent).toHaveLength(512);
    expect(requestContext(request({ "x-request-id": "has space" })).requestId).not.toBe("has space");
    expect(requestContext(request({ "x-request-id": "r".repeat(128) })).requestId).toBe("r".repeat(128));
  });
});

describe("truncateIp", () => {
  it.each([
    ["203.0.113.7", "203.0.113.0"],
    ["::ffff:203.0.113.7", "::ffff:203.0.113.0"],
    ["2001:db8:85a3:8d3:1319:8a2e:370:7348", "2001:db8:85a3::"],
    ["2001:db8::1", "2001:db8:0::"],
    ["fe80::1%eth0", "fe80:0:0::"],
    ["203.0.113.7:5678", "203.0.113.0"],
    ["[2001:db8::1]:443", "2001:db8:0::"],
  ])("%s becomes %s", (input, output) => {
    expect(truncateIp(input)).toBe(output);
  });

  it("gives nothing for a value that is not an IP address", () => {
    for (const bad of ["unknown", "203.0.113", "a.b.c.d", "1:2:3"]) expect(truncateIp(bad), bad).toBeUndefined();
  });
});

describe("opentrailHono", () => {
  it("sets the context for the rest of the request", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const mw = opentrailHono(audit, {
      getActor: () => ({ type: "user", id: "u1" }),
      getOrganizationId: async () => "org_1",
      source: "api",
    });
    const c = { req: { raw: request({ "x-real-ip": "203.0.113.7", "x-request-id": "r1" }) } };
    let logged: Awaited<ReturnType<typeof audit.log>> = null;
    await mw(c, async () => {
      await Promise.resolve();
      logged = await audit.log({ action: "invoice.updated" });
    });
    expect(logged).toMatchObject({
      actor: { type: "user", id: "u1" },
      organizationId: "org_1",
      context: { ip: "203.0.113.7", requestId: "r1", source: "api" },
    });
    expect(audit.context()).toBeUndefined();
  });

  it("falls back to the system actor when no one is signed in", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const mw = opentrailHono(audit, { getActor: () => null });
    let actorId: string | undefined;
    await mw({ req: { raw: request() } }, async () => {
      actorId = (await audit.log({ action: "invoice.updated" }))?.actor.id;
    });
    expect(actorId).toBe("system");
  });
});

describe("withOpentrail", () => {
  it("wraps a route handler and passes its arguments through", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const POST = withOpentrail(
      audit,
      async (req: Request, ctx: { params: { id: string } }) => {
        const e = await audit.log({ action: "invoice.updated", target: { type: "invoice", id: ctx.params.id } });
        return Response.json({ actor: e?.actor.id, ua: e?.context?.userAgent, method: req.method });
      },
      { getActor: (req) => ({ type: "user", id: req.headers.get("x-user") ?? "anon" }) },
    );
    const res = await POST(request({ "x-user": "u9", "user-agent": "next" }), { params: { id: "inv_1" } });
    expect(await res.json()).toEqual({ actor: "u9", ua: "next", method: "POST" });
  });

  it("takes a handler that reads Next's NextRequest, and ids that are numbers", async () => {
    class NextRequest extends Request {
      nextUrl = new URL(this.url);
    }
    const audit = opentrail({ database: memoryAdapter() });
    const POST = withOpentrail(
      audit,
      async (req: NextRequest) => {
        const e = await audit.log({ action: "invoice.updated", target: { type: "invoice", id: 7 } });
        return Response.json({ path: req.nextUrl.pathname, actor: e?.actor.id, org: e?.organizationId });
      },
      { getActor: () => ({ type: "user", id: 42 }), getOrganizationId: () => 9n },
    );
    const res = await POST(new NextRequest("https://app.test/api/invoices", { method: "POST" }));
    expect(await res.json()).toEqual({ path: "/api/invoices", actor: "42", org: "9" });
  });
});
