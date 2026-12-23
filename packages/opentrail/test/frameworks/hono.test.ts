import { type Context, Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { opentrailHono } from "../../src/hono";
import { opentrail } from "../../src/opentrail";

type User = { id: string; organizationId: string };
type Env = { Variables: { user?: User } };

/** An app whose own auth middleware sets `user`, as in Hono's docs. */
function makeApp() {
  const app = new Hono<Env>();
  app.use(async (c, next) => {
    if (c.req.header("authorization") === "Bearer abebe") c.set("user", { id: "u1", organizationId: "org_1" });
    await next();
  });
  return app;
}

describe("opentrailHono in a Hono app", () => {
  // The types are the test: `c` has `get`, with no annotation from the app.
  it("reads the signed-in user with c.get, as documented", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const app = makeApp();
    app.use(
      opentrailHono(audit, {
        getActor: (c) => (c.get("user") ? { type: "user", id: c.get("user").id } : null),
        getOrganizationId: (c) => c.get("user")?.organizationId,
      }),
    );
    app.post("/invoices", async (c) => {
      await audit.log({ action: "invoice.created" });
      return c.text("ok");
    });

    await app.request("/invoices", { method: "POST", headers: { authorization: "Bearer abebe" } });
    await app.request("/invoices", { method: "POST" });

    const { events } = await audit.query({});
    expect(events.map((e) => [e.actor.id, e.organizationId])).toEqual([
      ["system", undefined],
      ["u1", "org_1"],
    ]);
  });

  it("keeps the app's types on routes chained after it, and takes the app's context type", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const app = makeApp()
      .use(
        opentrailHono<Context<Env>>(audit, {
          getActor: (c) => {
            const user = c.get("user");
            // @ts-expect-error a user has no such field
            user?.nope;
            return user && { type: "user", id: user.id };
          },
        }),
      )
      .get("/me", (c) => {
        // @ts-expect-error a user has no such field
        c.get("user")?.nope;
        return c.text(c.get("user")?.id ?? "nobody");
      });
    const response = await app.request("/me", { headers: { authorization: "Bearer abebe" } });
    expect(await response.text()).toBe("u1");
  });
});

// Hono hands each request over with what its server knows about it in `c.env`, where its own getConnInfo looks.
describe("the client's address in a Hono app", () => {
  afterEach(() => vi.unstubAllGlobals());

  const servers = {
    Node: { incoming: { socket: { remoteAddress: "203.0.113.7" } } },
    "Node, given a server": { server: { incoming: { socket: { remoteAddress: "203.0.113.7" } } } },
    Deno: { remoteAddr: { hostname: "203.0.113.7" } },
    Bun: { requestIP: () => ({ address: "203.0.113.7" }) },
    "Bun, given a server": { server: { requestIP: () => ({ address: "203.0.113.7" }) } },
  };

  function app(options: Parameters<typeof opentrailHono>[1] = {}, max = 100) {
    const logger = { warn: vi.fn() };
    const audit = opentrail({
      database: memoryAdapter(),
      logger,
      authorize: () => ({ all: true }),
      rateLimit: { enabled: true, max },
    });
    const hono = new Hono();
    hono.use(opentrailHono(audit, options));
    hono.all("/api/audit/*", (c) => audit.handler(c.req.raw));
    hono.get("/view", async (c) => {
      const event = await audit.log({ action: "doc.viewed" });
      return c.text(event?.context?.ip ?? "none");
    });
    const view = async (env: object, headers: Record<string, string> = {}) =>
      (await hono.request("/view", { headers }, env)).text();
    return { hono, view, logger };
  }

  it.each(Object.entries(servers))("is the connection's when no proxy sent one: %s", async (name, env) => {
    if (name.startsWith("Bun")) vi.stubGlobal("Bun", {});
    const { view } = app();
    expect(await view(env)).toBe("203.0.113.7");
    // Behind a proxy the connection is the proxy's.
    expect(await view(env, { "x-forwarded-for": "198.51.100.9" })).toBe("198.51.100.9");
  });

  it("is the connection's when clientIp says to read no header", async () => {
    const { view } = app({ clientIp: () => undefined });
    expect(await view(servers.Node, { "x-forwarded-for": "198.51.100.9" })).toBe("203.0.113.7");
  });

  it("is what the rate limit counts by", async () => {
    const { hono, logger } = app({}, 1);
    const read = async (ip: string) =>
      (await hono.request("/api/audit/feed", {}, { incoming: { socket: { remoteAddress: ip } } })).status;
    expect(await read("203.0.113.7")).toBe(200);
    expect(await read("203.0.113.7")).toBe(429);
    expect(await read("203.0.113.8")).toBe(200);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("asks nothing of the bindings a Cloudflare Worker has in the same place", async () => {
    const requestIP = vi.fn();
    const { view } = app();
    expect(await view({ requestIP, server: { requestIP }, incoming: "queue", remoteAddr: 5 })).toBe("none");
    expect(await view(undefined as never)).toBe("none");
    expect(requestIP).not.toHaveBeenCalled();
  });
});
