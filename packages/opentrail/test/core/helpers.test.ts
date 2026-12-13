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
      request({ "x-forwarded-for": "203.0.113.7, 10.0.0.1", "user-agent": "test", "x-request-id": "r1" }),
    );
    expect(ctx).toEqual({ ip: "203.0.113.7", userAgent: "test", requestId: "r1", traceId: expect.any(String) });
  });

  it("takes the trace id from traceparent, or makes one", () => {
    const traced = requestContext(request({ traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" }));
    expect(traced.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(requestContext(request({ traceparent: "broken" })).traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it("prefers cf-connecting-ip and makes a request id when none is sent", () => {
    const ctx = requestContext(request({ "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": "1.1.1.1" }));
    expect(ctx.ip).toBe("198.51.100.1");
    expect(ctx.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("truncateIp", () => {
  it.each([
    ["203.0.113.7", "203.0.113.0"],
    ["::ffff:203.0.113.7", "::ffff:203.0.113.0"],
    ["2001:db8:85a3:8d3:1319:8a2e:370:7348", "2001:db8:85a3::"],
    ["2001:db8::1", "2001:db8:0::"],
    ["fe80::1%eth0", "fe80:0:0::"],
  ])("%s becomes %s", (input, output) => {
    expect(truncateIp(input)).toBe(output);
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
});
