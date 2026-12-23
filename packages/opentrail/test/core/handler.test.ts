import { describe, expect, it, vi } from "vitest";
import { defineActions } from "../../src/actions";
import { memoryAdapter } from "../../src/adapters/memory";
import type { Authorize, FeedResponse, HandlerQuery } from "../../src/handler";
import { type OpentrailOptions, opentrail } from "../../src/opentrail";
import type { OpentrailPlugin } from "../../src/plugin";

const actions = defineActions({
  "invoice.updated": { target: "invoice", message: "{actor} updated invoice {target}" },
  "invoice.paid": { target: "invoice" },
});

function setup(options: Partial<OpentrailOptions> = {}) {
  const logger = { warn: vi.fn() };
  const audit = opentrail({ database: memoryAdapter(), actions, logger, ...options });
  return { audit, logger };
}

async function seed(audit: ReturnType<typeof setup>["audit"]) {
  const alice = { type: "user" as const, id: "u_alice", name: "Alice" };
  const bob = { type: "user" as const, id: "u_bob", name: "Bob" };
  await audit.log({
    action: "invoice.updated",
    actor: alice,
    target: { type: "invoice", id: "1" },
    organizationId: "org_a",
  });
  await audit.log({
    action: "invoice.paid",
    actor: alice,
    target: { type: "invoice", id: "1" },
    organizationId: "org_a",
  });
  await audit.log({
    action: "invoice.updated",
    actor: bob,
    target: { type: "invoice", id: "2" },
    organizationId: "org_b",
  });
  await audit.log({ action: "report.generated", organizationId: "org_b" });
}

const get = (path: string, init?: RequestInit) => new Request(`https://app.example${path}`, init);

describe("audit.handler without authorize", () => {
  it("refuses every request with 403 and warns once", async () => {
    const { audit, logger } = setup();
    await seed(audit);
    for (const path of ["/api/audit/feed", "/api/audit/feed?organizationId=org_a"]) {
      const res = await audit.handler(get(path));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: { code: "FORBIDDEN", message: expect.any(String) } });
    }
    const event = (await audit.query()).events[0];
    expect((await audit.handler(get(`/api/audit/events/${event?.id}`))).status).toBe(403);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    // With the Better Auth plugin there is no authorize to pass: it says what to call instead.
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("call auth.api.getAuditFeed() instead"));
  });

  it.each([false, null, undefined] as const)("refuses when authorize returns %s", async (result) => {
    const { audit } = setup({ authorize: () => result });
    expect((await audit.handler(get("/api/audit/feed"))).status).toBe(403);
  });
});

describe("GET /feed", () => {
  it("returns events newest first, with cache disabled and the wording for their actions", async () => {
    const { audit } = setup({ authorize: () => ({ all: true }) });
    await seed(audit);
    const res = await audit.handler(get("/api/audit/feed"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as FeedResponse;
    expect(body.events.map((e) => e.action)).toEqual([
      "report.generated",
      "invoice.updated",
      "invoice.paid",
      "invoice.updated",
    ]);
    expect(typeof body.events[0]?.occurredAt).toBe("string");
    expect(body.actions).toEqual({
      "invoice.updated": { target: "invoice", message: "{actor} updated invoice {target}" },
      "invoice.paid": { target: "invoice" },
    });
    expect(body.nextCursor).toBeUndefined();
  });

  it("passes the parsed query to authorize and applies the filters", async () => {
    const seen: HandlerQuery[] = [];
    const { audit } = setup({
      authorize: (_req, q) => {
        seen.push(q);
        return { all: true };
      },
    });
    await seed(audit);
    const res = await audit.handler(
      get(
        "/api/audit/feed?targetType=invoice&targetId=1&actorId=u_alice&action=invoice.paid&action=invoice.updated&limit=1",
      ),
    );
    const body = (await res.json()) as FeedResponse;
    expect(seen[0]).toMatchObject({
      endpoint: "feed",
      target: { type: "invoice", id: "1" },
      actor: { id: "u_alice" },
      action: ["invoice.paid", "invoice.updated"],
      limit: 1,
    });
    expect(body.events.map((e) => e.action)).toEqual(["invoice.paid"]);
    expect(body.nextCursor).toEqual(expect.any(String));

    const next = await audit.handler(
      get(`/api/audit/feed?targetType=invoice&targetId=1&limit=1&cursor=${encodeURIComponent(body.nextCursor ?? "")}`),
    );
    expect(((await next.json()) as FeedResponse).events.map((e) => e.action)).toEqual(["invoice.updated"]);
  });

  it("limits reads to the organization authorize returns, and refuses a request for another one", async () => {
    const { audit } = setup({ authorize: () => ({ organizationId: "org_a" }) });
    await seed(audit);
    for (const path of ["/api/audit/feed", "/api/audit/feed?organizationId=org_a"]) {
      const body = (await (await audit.handler(get(path))).json()) as FeedResponse;
      expect(body.events).toHaveLength(2);
      expect(body.events.every((e) => e.organizationId === "org_a")).toBe(true);
    }
    // Answering with org_a's events would show the caller something other than it asked for.
    for (const path of ["/api/audit/feed?organizationId=org_b", "/api/audit/export?organizationId=org_b"]) {
      expect((await audit.handler(get(path))).status, path).toBe(403);
    }
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["an empty string", ""],
  ])("refuses an organizationId that is %s, instead of reading every organization", async (_, organizationId) => {
    // The usual bug: `return { organizationId: session.activeOrganizationId }`
    // for a user who has no active organization yet.
    const { audit } = setup({ authorize: () => ({ organizationId }) });
    await seed(audit);
    const res = await audit.handler(get("/api/audit/feed"));
    expect(res.status).toBe(403);
    const all = await audit.query();
    const event = all.events[0];
    expect((await audit.handler(get(`/api/audit/events/${event?.id}`))).status).toBe(403);
  });

  it("reads every organization only for { all: true }", async () => {
    const { audit } = setup({ authorize: () => ({ all: true }) });
    await seed(audit);
    const body = (await (await audit.handler(get("/api/audit/feed"))).json()) as FeedResponse;
    expect(body.events).toHaveLength(4);
  });

  it("refuses an empty scope, so a missing id never reads every organization", async () => {
    // What `{ ...(orgId && { organizationId: orgId }) }` returns for a user with no active organization.
    for (const result of [{}, { all: false }, { all: undefined }]) {
      const { audit } = setup({ authorize: () => result });
      await seed(audit);
      expect((await audit.handler(get("/api/audit/feed"))).status).toBe(403);
    }
  });

  it("answers 500 for true, and says to return { all: true }", async () => {
    const { audit, logger } = setup({ authorize: () => true as never });
    await seed(audit);
    const res = await audit.handler(get("/api/audit/feed"));
    expect(res.status).toBe(500);
    expect(String(logger.warn.mock.calls[0]?.[1])).toMatch(/\{ all: true \}/);
  });

  it("answers 500 for all: true with a limit, or an all that isn't a boolean", async () => {
    for (const result of [{ all: true, organizationId: "org_a" }, { all: true, actorId: "u_alice" }, { all: "yes" }]) {
      const { audit, logger } = setup({ authorize: () => result as never });
      await seed(audit);
      expect((await audit.handler(get("/api/audit/feed"))).status).toBe(500);
      expect(logger.warn).toHaveBeenCalled();
    }
  });

  it("limits the read when all is false and an id is given", async () => {
    const { audit } = setup({ authorize: () => ({ all: false, actorId: "u_alice" }) });
    await seed(audit);
    const body = (await (await audit.handler(get("/api/audit/feed"))).json()) as FeedResponse;
    expect(body.events.map((e) => e.actor.id)).toEqual(["u_alice", "u_alice"]);
  });

  it("lets authorize decide from the request and the query", async () => {
    const authorize: Authorize = (req, q) => {
      const user = req.headers.get("x-user");
      if (!user) return false;
      return q.actor?.id === user ? { actorId: user } : false;
    };
    const { audit } = setup({ authorize });
    await seed(audit);
    expect((await audit.handler(get("/api/audit/feed?actorId=u_bob"))).status).toBe(403);
    expect(
      (await audit.handler(get("/api/audit/feed?actorId=u_bob", { headers: { "x-user": "u_alice" } }))).status,
    ).toBe(403);
    const ok = await audit.handler(get("/api/audit/feed?actorId=u_alice", { headers: { "x-user": "u_alice" } }));
    expect(((await ok.json()) as FeedResponse).events).toHaveLength(2);
  });

  it.each([
    ["targetType=invoice", "targetType and targetId"],
    ["limit=ten", "limit"],
    ["limit=0", "limit"],
    ["from=yesterday", "from"],
    ["from=1", "from"],
    ["from=2026-02-30", "from"],
    ["to=2026-04-31T09:00:00Z", "to"],
    ["to=2026-12-01T09:00:00", "to"],
    [Array.from({ length: 51 }, (_, i) => `action=a.b${i}`).join("&"), "50 actions"],
    ["actorType=robot&actorId=x", "actorType"],
    ["actorType=user", "actorType needs actorId"],
    ["cursor=not-a-cursor", "cursor"],
  ])("answers 400 for %s", async (qs, message) => {
    const { audit } = setup({ authorize: () => ({ all: true }) });
    const res = await audit.handler(get(`/api/audit/feed?${qs}`));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain(message);
  });

  it("accepts ISO 8601 dates with a time zone", async () => {
    const { audit } = setup({ authorize: () => ({ all: true }) });
    await seed(audit);
    for (const qs of ["from=2020-01-01", "from=2020-01-01T00:00:00Z", "from=2020-01-01T03:00:00.5%2B03:00"]) {
      const res = await audit.handler(get(`/api/audit/feed?${qs}`));
      expect(res.status, qs).toBe(200);
      expect(((await res.json()) as FeedResponse).events, qs).toHaveLength(4);
    }
  });

  it("refuses a caller authorize turns away before telling it what is wrong with the query", async () => {
    const authorize = vi.fn<Authorize>(() => false);
    const { audit } = setup({ authorize });
    for (const path of ["/api/audit/feed?limit=ten", "/api/audit/export?format=xml", "/api/audit/actions?from=x"]) {
      expect((await audit.handler(get(path))).status, path).toBe(403);
    }
    // authorize saw only the endpoint, as the query didn't parse.
    expect(authorize).toHaveBeenCalledWith(expect.any(Request), { endpoint: "feed", params: {} });
  });

  it("caps the page at 100 events", async () => {
    const { audit } = setup({ authorize: () => ({ all: true }) });
    await audit.logMany(Array.from({ length: 105 }, () => ({ action: "report.generated" })));
    const body = (await (await audit.handler(get("/api/audit/feed?limit=500"))).json()) as FeedResponse;
    expect(body.events).toHaveLength(100);
  });

  it("only allows GET", async () => {
    const { audit } = setup({ authorize: () => ({ all: true }) });
    const res = await audit.handler(get("/api/audit/feed", { method: "POST" }));
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
  });
});

describe("GET /events/:id", () => {
  it("returns one event, and 404 when it is outside the forced organization", async () => {
    const { audit } = setup({ authorize: () => ({ organizationId: "org_a" }) });
    await seed(audit);
    const all = await audit.query();
    const inA = all.events.find((e) => e.organizationId === "org_a");
    const inB = all.events.find((e) => e.organizationId === "org_b");
    const res = await audit.handler(get(`/api/audit/events/${inA?.id}`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { event: { id: string } };
    expect(body.event.id).toBe(inA?.id);
    expect((await audit.handler(get(`/api/audit/events/${inB?.id}`))).status).toBe(404);
    expect((await audit.handler(get("/api/audit/events/nope"))).status).toBe(404);
  });

  it("tells authorize which event is asked for", async () => {
    const authorize = vi.fn(() => ({ all: true }));
    const { audit } = setup({ authorize });
    const event = await audit.log({ action: "report.generated" });
    await audit.handler(get(`/api/audit/events/${event?.id}`));
    expect(authorize).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ endpoint: "event", eventId: event?.id }),
    );
  });
});

describe("routing", () => {
  it("serves a custom base path and answers 404 outside it", async () => {
    const { audit } = setup({ authorize: () => ({ all: true }), basePath: "/internal/activity/" });
    expect((await audit.handler(get("/internal/activity/feed"))).status).toBe(200);
    expect((await audit.handler(get("/internal/activity/feed/"))).status).toBe(200);
    expect((await audit.handler(get("/api/audit/feed"))).status).toBe(404);
    expect((await audit.handler(get("/internal/activity/unknown"))).status).toBe(404);
  });

  it("serves at the root when basePath is empty", async () => {
    const { audit } = setup({ authorize: () => ({ all: true }), basePath: "" });
    expect((await audit.handler(get("/feed"))).status).toBe(200);
  });

  it("answers 500 without details when authorize throws", async () => {
    const { audit, logger } = setup({
      authorize: () => {
        throw new Error("session store down");
      },
    });
    const res = await audit.handler(get("/api/audit/feed"));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("session store");
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe("plugin endpoints", () => {
  const counts: OpentrailPlugin = {
    id: "counts",
    endpoints: {
      countByAction: {
        path: "/counts/:action",
        async handler({ params, queryEvents }) {
          const { events } = await queryEvents({ action: params.action as string, limit: 100 });
          return { action: params.action, count: events.length };
        },
      },
      ping: { method: "POST", path: "/ping", handler: () => new Response("pong") },
    },
  };

  it("pass authorize first and read inside the forced organization", async () => {
    const authorize = vi.fn<Authorize>(() => ({ organizationId: "org_a" }));
    const { audit } = setup({ authorize, plugins: [counts] });
    await seed(audit);
    const res = await audit.handler(get("/api/audit/counts/invoice.updated"));
    expect(await res.json()).toEqual({ action: "invoice.updated", count: 1 });
    expect(authorize).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ endpoint: "countByAction", params: { action: "invoice.updated" } }),
    );
  });

  it("match the path they name segment by segment, so an empty segment matches nothing", async () => {
    const { audit } = setup({ authorize: () => ({ all: true }), plugins: [counts] });
    await seed(audit);
    expect((await audit.handler(get("/api/audit/counts/invoice.updated"))).status).toBe(200);
    expect((await audit.handler(get("/api/audit/counts/invoice.updated/"))).status).toBe(200);
    for (const path of [
      "/api/audit//counts/invoice.updated",
      "/api/audit/counts//invoice.updated",
      "/api/audit/counts/",
      "/api/audit/counts/invoice.updated/more",
    ]) {
      expect((await audit.handler(get(path))).status, path).toBe(404);
    }
  });

  it("are refused when they would never answer, or authorize couldn't tell them apart", () => {
    const handler = () => null;
    const make =
      (...plugins: OpentrailPlugin[]) =>
      () =>
        setup({ plugins });
    const one = (id: string, endpoints: OpentrailPlugin["endpoints"]): OpentrailPlugin => ({ id, endpoints });
    expect(make(one("a", { mine: { path: "/feed", handler } }))).toThrow(/overlaps the built-in route \/feed/);
    expect(make(one("a", { mine: { path: "/events/stats", handler } }))).toThrow(/built-in route \/events\/:id/);
    expect(make(one("a", { mine: { method: "POST", path: "/actions", handler } }))).toThrow(/built-in route \/actions/);
    expect(
      make(one("a", { one: { path: "/stats/:id", handler } }), one("b", { two: { path: "/stats/today", handler } })),
    ).toThrow(/GET \/stats\/today overlaps Plugin "a", endpoint "one"/);
    expect(make(one("a", { feed: { path: "/mine", handler } }))).toThrow(
      /the name authorize gets for the built-in feed route/,
    );
    expect(make(one("a", { stats: { path: "/a", handler } }), one("b", { stats: { path: "/b", handler } }))).toThrow(
      /has the same name/,
    );
    expect(make(one("a", { mine: { path: "stats", handler } }))).toThrow(/must start with "\/"/);
    expect(make(one("a", { mine: { path: "/stats//today", handler } }))).toThrow(/empty segment/);
    // The same path with another method is fine.
    expect(
      make(
        one("a", { read: { path: "/notes", handler } }),
        one("b", { write: { method: "POST", path: "/notes", handler } }),
      ),
    ).not.toThrow();
  });

  it("can share a path with another method", async () => {
    const { audit } = setup({
      authorize: () => ({ all: true }),
      plugins: [
        { id: "a", endpoints: { read: { path: "/notes", handler: () => "read" } } },
        { id: "b", endpoints: { write: { method: "POST", path: "/notes", handler: () => "written" } } },
      ],
    });
    expect(await (await audit.handler(get("/api/audit/notes"))).json()).toBe("read");
    expect(await (await audit.handler(get("/api/audit/notes", { method: "POST" }))).json()).toBe("written");
    const put = await audit.handler(get("/api/audit/notes", { method: "PUT" }));
    expect(put.status).toBe(405);
    expect(put.headers.get("allow")).toBe("GET, POST");
  });

  it("are refused without authorize and keep their method", async () => {
    const { audit } = setup({ plugins: [counts] });
    expect((await audit.handler(get("/api/audit/counts/invoice.updated"))).status).toBe(403);
    const withAuth = setup({ authorize: () => ({ all: true }), plugins: [counts] }).audit;
    expect((await withAuth.handler(get("/api/audit/ping"))).status).toBe(405);
    const pong = await withAuth.handler(get("/api/audit/ping", { method: "POST" }));
    expect(await pong.text()).toBe("pong");
  });
});

describe("per-user limit", () => {
  it("limits every feed read to the actor authorize returns, and refuses a request for another one", async () => {
    const { audit } = setup({ authorize: () => ({ actorId: "u_alice" }) });
    await seed(audit);
    expect((await audit.handler(get("/api/audit/feed?actorId=u_bob"))).status).toBe(403);
    for (const path of [
      "/api/audit/feed",
      "/api/audit/feed?actorId=u_alice",
      "/api/audit/feed?targetType=invoice&targetId=2",
    ]) {
      const body = (await (await audit.handler(get(path))).json()) as FeedResponse;
      expect(body.events.every((e) => e.actor.id === "u_alice")).toBe(true);
    }
    const all = (await (await audit.handler(get("/api/audit/feed"))).json()) as FeedResponse;
    expect(all.events).toHaveLength(2);
    const otherInvoice = (await (
      await audit.handler(get("/api/audit/feed?targetType=invoice&targetId=2"))
    ).json()) as FeedResponse;
    expect(otherInvoice.events).toHaveLength(0);
  });

  it("matches the actor type too when authorize returns one", async () => {
    const { audit } = setup({ authorize: () => ({ actorId: "billing", actorType: "system" }) });
    await audit.log({ action: "report.generated", actor: { type: "system", id: "billing" } });
    await audit.log({ action: "report.generated", actor: { type: "user", id: "billing" } });
    const body = (await (await audit.handler(get("/api/audit/feed"))).json()) as FeedResponse;
    expect(body.events).toHaveLength(1);
    expect(body.events[0]?.actor.type).toBe("system");
  });

  it("combines with the organization limit", async () => {
    const { audit } = setup({ authorize: () => ({ organizationId: "org_b", actorId: "u_alice" }) });
    await seed(audit);
    await audit.log({ action: "invoice.paid", actor: { type: "user", id: "u_alice" }, organizationId: "org_b" });
    const body = (await (await audit.handler(get("/api/audit/feed"))).json()) as FeedResponse;
    expect(body.events).toHaveLength(1);
    expect(body.events[0]).toMatchObject({ organizationId: "org_b", actor: { id: "u_alice" } });
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["an empty string", ""],
  ])("refuses an actorId that is %s, instead of reading everyone's events", async (_, actorId) => {
    // The usual bug: `return { actorId: session?.user.id }` for a signed-out visitor.
    const { audit } = setup({ authorize: () => ({ actorId }) });
    await seed(audit);
    expect((await audit.handler(get("/api/audit/feed"))).status).toBe(403);
    const event = (await audit.query()).events[0];
    expect((await audit.handler(get(`/api/audit/events/${event?.id}`))).status).toBe(403);
  });

  it.each([
    ["a session object", Object.assign(Object.create({ user: {} }), { organizationId: "org_a" })],
    ["a Response", new Response("ok")],
    ["an array", []],
    ["a Date", new Date()],
    ["a string", "yes"],
    ["a number", 1],
  ])("refuses %s instead of reading every organization", async (_name, result) => {
    const { audit } = setup({ authorize: () => result as never });
    await seed(audit);
    expect((await audit.handler(get("/api/audit/feed"))).status).toBe(403);
  });

  it("answers 500 for a scope with an unknown key, so a typo never widens a read", async () => {
    const { audit, logger } = setup({ authorize: () => ({ orgId: "org_a" }) as never });
    await seed(audit);
    expect((await audit.handler(get("/api/audit/feed"))).status).toBe(500);
    expect(String(logger.warn.mock.calls[0]?.[1])).toMatch(/unknown keys: orgId/);
  });

  it("reads numeric ids as text", async () => {
    const { audit } = setup({ authorize: () => ({ organizationId: 7, actorId: 12n }) as never });
    await audit.log({
      action: "report.generated",
      actor: { type: "user", id: 12 as never },
      organizationId: 7 as never,
    });
    await audit.log({ action: "report.generated", actor: { type: "user", id: "13" }, organizationId: "7" });
    const body = (await (await audit.handler(get("/api/audit/feed"))).json()) as FeedResponse;
    expect(body.events.map((e) => [e.actor.id, e.organizationId])).toEqual([["12", "7"]]);
  });

  it("answers 500 for an actorType without an actorId, or one that isn't known", async () => {
    for (const result of [{ actorType: "user" as const }, { actorId: "u_alice", actorType: "robot" as "user" }]) {
      const { audit, logger } = setup({ authorize: () => result });
      await seed(audit);
      expect((await audit.handler(get("/api/audit/feed"))).status).toBe(500);
      expect(logger.warn).toHaveBeenCalled();
    }
  });

  it("answers 404 for someone else's event", async () => {
    const { audit } = setup({ authorize: () => ({ actorId: "u_alice" }) });
    await seed(audit);
    const all = await audit.query();
    const mine = all.events.find((e) => e.actor.id === "u_alice");
    const theirs = all.events.find((e) => e.actor.id === "u_bob");
    expect((await audit.handler(get(`/api/audit/events/${mine?.id}`))).status).toBe(200);
    expect((await audit.handler(get(`/api/audit/events/${theirs?.id}`))).status).toBe(404);
  });

  it("keeps plugin endpoints inside the limit", async () => {
    const plugin: OpentrailPlugin = {
      id: "mine",
      endpoints: {
        count: {
          path: "/count",
          async handler({ queryEvents, scope }) {
            const mine = await queryEvents({ limit: 100 });
            const bobs = await queryEvents({ actor: { id: "u_bob" }, limit: 100 });
            return { mine: mine.events.length, bobs: bobs.events.length, scope };
          },
        },
      },
    };
    const { audit } = setup({ authorize: () => ({ actorId: "u_alice", actorType: "user" }), plugins: [plugin] });
    await seed(audit);
    const body = await (await audit.handler(get("/api/audit/count"))).json();
    expect(body).toEqual({ mine: 2, bobs: 0, scope: { actor: { id: "u_alice", type: "user" } } });
  });
});

describe("what was done on someone's behalf", () => {
  async function seeded(authorize: Authorize) {
    const { audit, logger } = setup({ authorize });
    await seed(audit);
    // An agent and an admin acting for Alice, and an agent acting for Bob.
    const agent = await audit.log({
      action: "invoice.paid",
      actor: { type: "agent", id: "agent_1", onBehalfOf: "u_alice" },
      target: { type: "invoice", id: "3" },
      organizationId: "org_a",
    });
    const admin = await audit.log({
      action: "invoice.updated",
      actor: { type: "user", id: "u_admin", onBehalfOf: "u_alice" },
      target: { type: "invoice", id: "3" },
      organizationId: "org_a",
    });
    const forBob = await audit.log({
      action: "invoice.paid",
      actor: { type: "agent", id: "agent_1", onBehalfOf: "u_bob" },
      target: { type: "invoice", id: "4" },
      organizationId: "org_b",
    });
    return { audit, logger, agent, admin, forBob };
  }
  const feed = async (audit: ReturnType<typeof setup>["audit"], path: string) => {
    const res = await audit.handler(get(path));
    return { status: res.status, body: res.status === 200 ? ((await res.json()) as FeedResponse) : undefined };
  };

  it("filters the feed by ?onBehalfOf=", async () => {
    const { audit, agent, admin } = await seeded(() => ({ all: true }));
    const { body } = await feed(audit, "/api/audit/feed?onBehalfOf=u_alice");
    expect(body?.events.map((e) => e.id)).toEqual([admin?.id, agent?.id]);
  });

  it("reads a person's own events and those done for them, with includeOnBehalfOf from authorize", async () => {
    const { audit, agent, admin, forBob } = await seeded(() => ({
      actorId: "u_alice",
      actorType: "user",
      includeOnBehalfOf: true,
    }));
    const { body } = await feed(audit, "/api/audit/feed");
    expect(body?.events.map((e) => e.actor.id)).toEqual(["u_admin", "agent_1", "u_alice", "u_alice"]);
    expect((await audit.handler(get(`/api/audit/events/${agent?.id}`))).status).toBe(200);
    expect((await audit.handler(get(`/api/audit/events/${admin?.id}`))).status).toBe(200);
    expect((await audit.handler(get(`/api/audit/events/${forBob?.id}`))).status).toBe(404);
    // Filters narrow inside it; another person's events stay out.
    const paid = await feed(audit, "/api/audit/feed?action=invoice.paid");
    expect(paid.body?.events.map((e) => e.actor.id)).toEqual(["agent_1", "u_alice"]);
    expect((await feed(audit, "/api/audit/feed?actorId=u_bob")).status).toBe(403);
    expect((await feed(audit, "/api/audit/feed?onBehalfOf=u_bob")).body?.events).toEqual([]);
  });

  it("lets a request narrow the scope by the actor's type, or to what they did themselves", async () => {
    const { audit } = await seeded(() => ({ actorId: "u_alice", includeOnBehalfOf: true }));
    await audit.log({ action: "invoice.paid", actor: { type: "api_key", id: "u_alice" } });
    const types = async (query: string) =>
      (await feed(audit, `/api/audit/feed?actorId=u_alice${query}`)).body?.events.map((e) => e.actor.type);
    expect(await types("&includeOnBehalfOf=false")).toEqual(["api_key", "user", "user"]);
    expect(await types("&includeOnBehalfOf=false&actorType=api_key")).toEqual(["api_key"]);
    const { audit: own } = await seeded(() => ({ actorId: "u_alice" }));
    await own.log({ action: "invoice.paid", actor: { type: "api_key", id: "u_alice" } });
    const { body } = await feed(own, "/api/audit/feed?actorId=u_alice&actorType=api_key");
    expect(body?.events.map((e) => e.actor.type)).toEqual(["api_key"]);
  });

  it("doesn't let a request widen the scope with ?includeOnBehalfOf=", async () => {
    const { audit } = await seeded(() => ({ actorId: "u_alice" }));
    const { body } = await feed(audit, "/api/audit/feed?actorId=u_alice&includeOnBehalfOf=true");
    expect(body?.events.map((e) => e.actor.id)).toEqual(["u_alice", "u_alice"]);
  });

  it("takes ?includeOnBehalfOf= with an actorId, when the scope allows the read", async () => {
    const { audit, agent } = await seeded(() => ({ organizationId: "org_a" }));
    const { body } = await feed(audit, "/api/audit/feed?actorId=u_alice&includeOnBehalfOf=true&action=invoice.paid");
    expect(body?.events.map((e) => e.id)).toContain(agent?.id);
    expect((await feed(audit, "/api/audit/feed?includeOnBehalfOf=true")).status).toBe(400);
    expect((await feed(audit, "/api/audit/feed?actorId=u_alice&includeOnBehalfOf=yes")).status).toBe(400);
  });

  it("answers 500 for includeOnBehalfOf without an actorId, or that isn't true or false", async () => {
    for (const result of [
      { organizationId: "org_a", includeOnBehalfOf: true },
      { actorId: "u_alice", includeOnBehalfOf: "yes" },
    ]) {
      const { audit, logger } = await seeded(() => result as never);
      expect((await audit.handler(get("/api/audit/feed"))).status).toBe(500);
      expect(logger.warn).toHaveBeenCalled();
    }
  });
});

describe("explorer filters", () => {
  it("searches and filters by outcome inside the forced organization", async () => {
    const { audit } = setup({ authorize: () => ({ organizationId: "org_a" }) });
    await seed(audit);
    await audit.log({
      action: "invoice.paid",
      outcome: "failure",
      actor: { type: "user", id: "u_carol", name: "Carol" },
      target: { type: "invoice", id: "1" },
      organizationId: "org_a",
    });
    const feed = async (qs: string) =>
      ((await (await audit.handler(get(`/api/audit/feed?${qs}`))).json()) as FeedResponse).events;

    expect((await feed("search=alice")).map((e) => e.action)).toEqual(["invoice.paid", "invoice.updated"]);
    // Bob is in org_b, which this caller can't read.
    expect(await feed("search=bob")).toEqual([]);
    expect((await feed("outcome=failure")).map((e) => e.actor.id)).toEqual(["u_carol"]);
    expect((await feed("search=PAID&outcome=success")).map((e) => e.actor.id)).toEqual(["u_alice"]);
    expect((await feed("search=%20%20")).length).toBe(3);
  });

  it("passes search and outcome to authorize", async () => {
    const authorize = vi.fn<Authorize>(() => ({ all: true }));
    const { audit } = setup({ authorize });
    await audit.handler(get("/api/audit/feed?search=inv&outcome=failure"));
    expect(authorize.mock.calls[0]?.[1]).toMatchObject({ search: "inv", outcome: "failure" });
  });

  it("answers 400 for an unknown outcome or a search that is too long", async () => {
    const { audit } = setup({ authorize: () => ({ all: true }) });
    expect((await audit.handler(get("/api/audit/feed?outcome=maybe"))).status).toBe(400);
    const res = await audit.handler(get(`/api/audit/feed?search=${"x".repeat(101)}`));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: { code: "INVALID_QUERY", message: expect.stringContaining("100") } });
  });

  it("applies search and outcome to the export too", async () => {
    const { audit } = setup({ authorize: () => ({ all: true }) });
    await seed(audit);
    const res = await audit.handler(get("/api/audit/export?format=ndjson&search=bob"));
    const lines = (await res.text()).trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string).actor.id).toBe("u_bob");
  });

  it("names limit when the export limit is 0", async () => {
    const { audit } = setup({ authorize: () => ({ all: true }) });
    const res = await audit.handler(get("/api/audit/export?limit=0"));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/^limit/);
  });

  it("says when the export was cut, and goes on from its cursor", async () => {
    const { audit } = setup({ authorize: () => ({ all: true }) });
    for (let i = 0; i < 5; i++) await audit.log({ action: "report.generated", target: { type: "report", id: `${i}` } });
    const ids: string[] = [];
    let cursor: string | null = null;
    const counts: string[] = [];
    for (let part = 0; part < 4; part++) {
      const res = await audit.handler(
        get(`/api/audit/export?format=ndjson&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`),
      );
      expect(res.status).toBe(200);
      counts.push(res.headers.get("opentrail-export-count") as string);
      ids.push(
        ...(await res.text())
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l).target.id),
      );
      cursor = res.headers.get("opentrail-next-cursor");
      if (!cursor) break;
    }
    // Newest first, in three parts: the last one has no cursor, because nothing was left out.
    expect(counts).toEqual(["2", "2", "1"]);
    expect(ids).toEqual(["4", "3", "2", "1", "0"]);
    // Each part logged an audit_log.exported event, so ask for the reports alone.
    const all = await audit.handler(get("/api/audit/export?format=ndjson&action=report.generated"));
    expect(all.headers.get("opentrail-export-count")).toBe("5");
    expect(all.headers.get("opentrail-next-cursor")).toBeNull();
  });

  it("answers 500, not a cut file with 200, when the database fails partway", async () => {
    const database = memoryAdapter();
    const audit = opentrail({ database, authorize: () => ({ all: true }), logger: { warn: vi.fn() } });
    await audit.logMany(Array.from({ length: 150 }, () => ({ action: "report.generated" })));
    const query = database.query.bind(database);
    let calls = 0;
    database.query = async (q) => {
      if (++calls === 2) throw new Error("connection lost");
      return query(q);
    };
    const res = await audit.handler(get("/api/audit/export?format=ndjson"));
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: { code: "INTERNAL_ERROR" } });
  });

  it("starts a CSV with a byte order mark, so spreadsheets read UTF-8 text such as Amharic", async () => {
    const { audit } = setup({ authorize: () => ({ all: true }) });
    await audit.log({ action: "report.generated", actor: { type: "user", id: "u1", name: "አበበ" } });
    const bytes = new Uint8Array(await (await audit.handler(get("/api/audit/export"))).arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(bytes)).toContain("አበበ");
  });
});

describe("export record", () => {
  const abebe = { type: "user" as const, id: "u_abebe", name: "Abebe" };

  it("logs each export through the handler: who, what and how many", async () => {
    const { audit } = setup({ authorize: () => ({ organizationId: "org_a", viewer: abebe }) });
    await seed(audit);
    const res = await audit.handler(
      get("/api/audit/export?format=csv&action=invoice.updated", { headers: { "user-agent": "Firefox" } }),
    );
    expect(res.status).toBe(200);
    const records = (await audit.query({ action: "audit_log.exported" })).events;
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      actor: abebe,
      organizationId: "org_a",
      context: { userAgent: "Firefox" },
      metadata: {
        format: "csv",
        count: 1,
        cut: false,
        filters: { action: ["invoice.updated"], organizationId: "org_a" },
      },
    });
  });

  it("notes a file that was cut, and logs with the request's actor when authorize names no viewer", async () => {
    const { audit } = setup({ authorize: () => ({ all: true }), strictActions: true });
    for (let i = 0; i < 3; i++) await audit.log({ action: "invoice.paid", target: { type: "invoice", id: `${i}` } });
    const res = await audit.withContext({ actor: abebe }, () =>
      audit.handler(get("/api/audit/export?format=ndjson&limit=2")),
    );
    expect(res.status).toBe(200);
    const [record] = (await audit.query({ action: "audit_log.exported" })).events;
    expect(record).toMatchObject({ actor: abebe, metadata: { format: "ndjson", count: 2, cut: true, filters: {} } });
    expect(record?.organizationId).toBeUndefined();
  });

  it("warns once when a download can't say who took it", async () => {
    const logger = { warn: vi.fn() };
    const { audit } = setup({ authorize: () => ({ organizationId: "org_a" }), logger });
    await audit.withContext({ actor: abebe }, () => audit.handler(get("/api/audit/export")));
    expect(logger.warn).not.toHaveBeenCalled();
    expect((await audit.handler(get("/api/audit/export"))).status).toBe(200);
    expect((await audit.handler(get("/api/audit/export"))).status).toBe(200);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toMatch(/download.*"system".*viewer: \{ id/s);
    const actors = (await audit.query({ action: "audit_log.exported" })).events.map((e) => e.actor.id);
    expect(actors).toEqual(["system", "system", "u_abebe"]);
  });

  it("records the IP and trace the app's middleware set, and reads the IP as the rate limit does", async () => {
    const headers = { "x-forwarded-for": "203.0.113.7", "cf-connecting-ip": "198.51.100.2", "user-agent": "Firefox" };
    const setups = {
      "198.51.100.2": { rateLimit: { clientIp: { header: "cf-connecting-ip" } } },
      "203.0.113.7": {},
    };
    for (const [ip, options] of Object.entries(setups)) {
      const { audit } = setup({ authorize: () => ({ all: true }), ...options });
      await audit.handler(get("/api/audit/export", { headers }));
      const middleware = { ip: "192.0.2.1", traceId: "a".repeat(32) };
      await audit.withContext(middleware, () => audit.handler(get("/api/audit/export", { headers })));
      const contexts = (await audit.query({ action: "audit_log.exported" })).events.map((e) => e.context);
      expect(contexts).toMatchObject([
        { ...middleware, userAgent: "Firefox" },
        { ip, userAgent: "Firefox" },
      ]);
    }
  });

  it("stops reading, and records nothing, when the client leaves", async () => {
    const database = memoryAdapter();
    const logger = { warn: vi.fn() };
    const audit = opentrail({ database, logger, authorize: () => ({ all: true, viewer: abebe }) });
    await audit.logMany(Array.from({ length: 450 }, () => ({ action: "invoice.paid" })));
    const query = database.query.bind(database);
    const client = new AbortController();
    const read = vi.fn(async (q: Parameters<typeof query>[0]) => {
      if (read.mock.calls.length === 2) client.abort();
      return query(q);
    });
    database.query = read;
    const res = await audit.handler(get("/api/audit/export", { signal: client.signal }));
    expect(res.status).toBe(499);
    expect(read).toHaveBeenCalledTimes(2);
    expect(logger.warn).not.toHaveBeenCalled();
    expect((await audit.query({ action: "audit_log.exported" })).events).toEqual([]);
  });

  it("logs nothing when authorize refuses or the export fails", async () => {
    const database = memoryAdapter();
    let allow = false;
    const audit = opentrail({
      database,
      authorize: () => (allow ? { all: true, viewer: abebe } : false),
      logger: { warn: vi.fn() },
    });
    await audit.log({ action: "invoice.paid" });
    expect((await audit.handler(get("/api/audit/export"))).status).toBe(403);
    allow = true;
    const query = database.query.bind(database);
    database.query = async () => {
      throw new Error("connection lost");
    };
    expect((await audit.handler(get("/api/audit/export"))).status).toBe(500);
    database.query = query;
    expect((await audit.query({ action: "audit_log.exported" })).events).toEqual([]);
  });

  it("follows onError when the record can't be written: warns and serves, or with throw answers 500", async () => {
    for (const onError of ["warn", "throw"] as const) {
      const database = memoryAdapter();
      const logger = { warn: vi.fn() };
      const audit = opentrail({ database, onError, logger, authorize: () => ({ all: true, viewer: abebe }) });
      await audit.log({ action: "invoice.paid" });
      database.insert = async () => {
        throw new Error("disk full");
      };
      const res = await audit.handler(get("/api/audit/export"));
      expect(res.status).toBe(onError === "warn" ? 200 : 500);
      expect(logger.warn).toHaveBeenCalled();
    }
  });

  it("refuses a viewer that isn't an actor", async () => {
    const { audit, logger } = setup({ authorize: () => ({ all: true, viewer: { id: "" } as never }) });
    expect((await audit.handler(get("/api/audit/export"))).status).toBe(500);
    expect(logger.warn).toHaveBeenCalledWith(
      "[opentrail] audit.handler failed.",
      expect.objectContaining({
        message: expect.stringContaining("viewer"),
      }),
    );
  });
});

describe("hidden fields", () => {
  async function seeded(hide: unknown) {
    const plugin: OpentrailPlugin = {
      id: "peek",
      endpoints: {
        peek: {
          path: "/peek",
          async handler({ queryEvents, scope }) {
            const { events } = await queryEvents({ limit: 10 });
            return { events, hide: scope.hide ?? null };
          },
        },
      },
    };
    const logger = { warn: vi.fn() };
    const audit = opentrail({
      database: memoryAdapter(),
      actions,
      logger,
      plugins: [plugin],
      authorize: () => ({ organizationId: "org_a", hide }) as never,
    });
    const logged = await audit.log({
      action: "invoice.updated",
      actor: { type: "user", id: "u_alice", name: "Alice" },
      target: { type: "invoice", id: "1", name: "INV-1" },
      organizationId: "org_a",
      changes: { salary: { before: 100, after: 200 }, title: { before: "Clerk", after: "Lead" } },
      metadata: { reason: "promotion" },
      context: { ip: "10.0.0.7", userAgent: "Firefox", traceId: "trace_1" },
    });
    return { audit, logger, id: logged?.id as string };
  }

  const hide = ["ip", "userAgent", "changes.salary", "metadata"];

  it("leaves out what authorize hides, on the feed, one event and plugin routes", async () => {
    const { audit, id } = await seeded(hide);
    const feed = (await (await audit.handler(get("/api/audit/feed"))).json()) as FeedResponse;
    const one = (await (await audit.handler(get(`/api/audit/events/${id}`))).json()) as { event: unknown };
    const peek = (await (await audit.handler(get("/api/audit/peek"))).json()) as { events: unknown[]; hide: unknown };
    for (const event of [feed.events[0], one.event, peek.events[0]]) {
      expect(event).toMatchObject({
        actor: { name: "Alice" },
        target: { name: "INV-1" },
        changes: { title: { before: "Clerk", after: "Lead" } },
        context: { traceId: "trace_1" },
      });
      const e = event as { changes: object; context: object; metadata?: unknown };
      expect(e.changes).not.toHaveProperty("salary");
      expect(e.context).not.toHaveProperty("ip");
      expect(e.context).not.toHaveProperty("userAgent");
      expect(e.metadata).toBeUndefined();
    }
    expect(peek.hide).toEqual(hide);
    // What is stored is untouched.
    expect((await audit.get(id))?.context?.ip).toBe("10.0.0.7");
  });

  it("leaves it out of exports too, and the export record says what was hidden", async () => {
    const { audit } = await seeded(hide);
    const csv = await (await audit.handler(get("/api/audit/export?format=csv&action=invoice.updated"))).text();
    const [header, row] = csv.replace("\uFEFF", "").trim().split("\r\n");
    const cells = Object.fromEntries(
      (header as string).split(",").map((name, i) => [name, (row as string).match(/("([^"]|"")*"|[^,]*)(,|$)/g)?.[i]]),
    );
    expect(cells.ip).toBe(",");
    expect(cells.user_agent).toBe(",");
    expect(row).not.toContain("salary");
    expect(row).not.toContain("promotion");
    expect(row).toContain("Lead");
    const nd = await (await audit.handler(get("/api/audit/export?format=ndjson&action=invoice.updated"))).text();
    const event = JSON.parse(nd.trim());
    expect(event.context).toEqual({ traceId: "trace_1" });
    expect(event.changes).toEqual({ title: { before: "Clerk", after: "Lead" } });
    const [record] = (await audit.query({ action: "audit_log.exported" })).events;
    expect(record?.metadata).toMatchObject({ hidden: hide });
  });

  it("refuses a hide it doesn't know, so a typo never shows a field", async () => {
    for (const bad of [["ipAddress"], "ip", ["changes."], [42]]) {
      const { audit, logger } = await seeded(bad);
      expect((await audit.handler(get("/api/audit/feed"))).status).toBe(500);
      expect(logger.warn).toHaveBeenCalledWith(
        "[opentrail] audit.handler failed.",
        expect.objectContaining({ message: expect.stringContaining("authorize returned a hide") }),
      );
    }
  });
});

describe("GET /actions", () => {
  it("lists every defined action once authorize allows it", async () => {
    const authorize = vi.fn<Authorize>(() => ({ organizationId: "org_a" }));
    const { audit } = setup({ authorize });
    const res = await audit.handler(get("/api/audit/actions"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      actions: {
        "invoice.updated": { target: "invoice", message: "{actor} updated invoice {target}" },
        "invoice.paid": { target: "invoice" },
      },
    });
    expect(authorize.mock.calls[0]?.[1]).toMatchObject({ endpoint: "actions" });
  });

  it("is refused without authorize, returns an empty map without actions, and only allows GET", async () => {
    expect((await setup({ authorize: undefined }).audit.handler(get("/api/audit/actions"))).status).toBe(403);
    const plain = opentrail({ database: memoryAdapter(), authorize: () => ({ all: true }) });
    expect(await (await plain.handler(get("/api/audit/actions"))).json()).toEqual({ actions: {} });
    const post = await plain.handler(get("/api/audit/actions", { method: "POST" }));
    expect(post.status).toBe(405);
  });
});

describe("audit.query search", () => {
  it("trims the search, ignores a blank one and refuses a bad outcome", async () => {
    const { audit } = setup();
    await seed(audit);
    expect((await audit.query({ search: "  alice " })).events).toHaveLength(2);
    expect((await audit.query({ search: "   " })).events).toHaveLength(4);
    await expect(audit.query({ outcome: "maybe" as never })).rejects.toThrow(/outcome/);
    await expect(audit.query({ search: "x".repeat(101) })).rejects.toThrow(/100/);
  });
});
