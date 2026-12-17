import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { APIError } from "../../src/error-codes";
import { opentrail } from "../../src/opentrail";
import { definePlugin } from "../../src/plugin";

const stats = definePlugin({
  id: "stats",
  endpoints: {
    counts: {
      path: "/stats/counts",
      handler: async ({ queryEvents, query }) => {
        const { events } = await queryEvents({ limit: 100, ...(query.action ? { action: query.action } : {}) });
        return { count: events.length, newest: events[0]?.occurredAt as Date | undefined };
      },
    },
    note: {
      method: "POST",
      path: "/stats/notes/:id",
      handler: async ({ request, params }) => ({ id: params.id, body: await request.json() }),
    },
  },
});

/** Who the headers say is asking, as a session cookie would. */
const authorize = (request: Request) => {
  const team = request.headers.get("x-team");
  if (!team) return null;
  return request.headers.has("x-no-ip") ? { organizationId: team, hide: ["ip" as const] } : { organizationId: team };
};

function setup() {
  return opentrail({ database: memoryAdapter(), logger: { warn: vi.fn() }, plugins: [stats], authorize });
}

async function seed(audit: ReturnType<typeof setup>) {
  const mine = await audit.log({
    action: "invoice.paid",
    organizationId: "team_a",
    target: { type: "invoice", id: "inv_1" },
    context: { ip: "203.0.113.5" },
  });
  const theirs = await audit.log({ action: "invoice.paid", organizationId: "team_b" });
  return { mine, theirs };
}

describe("audit.api", () => {
  it("reads the feed as the person in the headers, through authorize, with real events", async () => {
    const audit = setup();
    const { mine } = await seed(audit);
    const page = await audit.api.feed({ headers: { "x-team": "team_a" } });
    expect(page.events.map((e) => e.id)).toEqual([mine?.id]);
    expect(page.events[0]?.occurredAt).toBeInstanceOf(Date);
    expect(page.actions).toEqual({});
    const filtered = await audit.api.feed({
      headers: new Headers({ "x-team": "team_a" }),
      query: { targetType: "invoice", targetId: "inv_2", from: new Date("2026-01-01") },
    });
    expect(filtered.events).toEqual([]);
    expectTypeOf(page.events).toEqualTypeOf<(typeof audit.$Infer.Event)[]>();
  });

  it("throws an APIError with the handler's status and code", async () => {
    const audit = setup();
    const refused = await audit.api.feed({}).catch((e: unknown) => e);
    expect(APIError.is(refused)).toBe(true);
    expect(refused).toMatchObject({ status: 403, code: "FORBIDDEN" });
    const bad = await audit.api.feed({ headers: { "x-team": "team_a" }, query: { limit: 0 } }).catch((e) => e);
    expect(bad).toMatchObject({ status: 400, code: "INVALID_QUERY" });
  });

  it("answers with the Response itself with asResponse", async () => {
    const audit = setup();
    await seed(audit);
    const res = await audit.api.feed({ headers: { "x-team": "team_a" }, asResponse: true });
    expectTypeOf(res).toEqualTypeOf<Response>();
    expect(res.status).toBe(200);
    expect((await res.json()).events).toHaveLength(1);
  });

  it("reads one event in scope, hides what authorize hides, and keeps others' events out", async () => {
    const audit = setup();
    const { mine, theirs } = await seed(audit);
    const { event } = await audit.api.event({
      headers: { "x-team": "team_a", "x-no-ip": "1" },
      params: { id: mine?.id as string },
    });
    expect(event.id).toBe(mine?.id);
    expect(event.context?.ip).toBeUndefined();
    const hidden = await audit.api
      .event({ headers: { "x-team": "team_a" }, params: { id: theirs?.id as string } })
      .catch((e) => e);
    expect(hidden).toMatchObject({ status: 404, code: "NOT_FOUND" });
  });

  it("lists actions, and exports a file it records like the handler's", async () => {
    const audit = setup();
    await seed(audit);
    expect(await audit.api.actions({ headers: { "x-team": "team_a" } })).toEqual({ actions: {} });
    const file = await audit.api.export({ headers: { "x-team": "team_a" }, query: { format: "ndjson" } });
    expect(file).toBeInstanceOf(Response);
    expect((await file.text()).trim().split("\n")).toHaveLength(1);
    const { events } = await audit.query({ action: "audit_log.exported" });
    expect(events).toHaveLength(1);
  });

  it("calls a plugin's endpoints by name, and gives back what they returned", async () => {
    const audit = setup();
    await seed(audit);
    const counts = await audit.api.counts({ headers: { "x-team": "team_a" } });
    expect(counts.count).toBe(1);
    expect(counts.newest).toBeInstanceOf(Date);
    expectTypeOf(counts).toEqualTypeOf<{ count: number; newest: Date | undefined }>();
    const note = await audit.api.note({ headers: { "x-team": "team_a" }, params: { id: "n1" }, body: { text: "hi" } });
    expect(note).toEqual({ id: "n1", body: { text: "hi" } });
  });

  it("skips the rate limit, the plugins' onRequest and the origin check, as Better Auth's auth.api does", async () => {
    const onRequest = vi.fn(async () => {});
    const audit = opentrail({
      database: memoryAdapter(),
      authorize,
      rateLimit: { enabled: true, max: 1 },
      plugins: [stats, { id: "watch", onRequest }],
    });
    for (let i = 0; i < 3; i++) {
      await audit.api.feed({ headers: { "x-team": "team_a", cookie: "s=1", origin: "https://evil.test" } });
    }
    expect(onRequest).not.toHaveBeenCalled();
  });

  it("takes the scope from the call's own authorize, on every route, as the Better Auth plugin passes it", async () => {
    const audit = setup();
    const { mine, theirs } = await seed(audit);
    // The session is already known: no headers, and the instance's authorize is not asked.
    const asTeamB = () => ({ organizationId: "team_b" });
    expect((await audit.api.feed({ authorize: asTeamB })).events.map((e) => e.id)).toEqual([theirs?.id]);
    expect((await audit.api.event({ authorize: asTeamB, params: { id: theirs?.id as string } })).event.id).toBe(
      theirs?.id,
    );
    await expect(audit.api.event({ authorize: asTeamB, params: { id: mine?.id as string } })).rejects.toMatchObject({
      status: 404,
    });
    expect((await audit.api.counts({ authorize: asTeamB })).count).toBe(1);
    const file = await audit.api.export({
      authorize: () => ({ organizationId: "team_a", viewer: { id: "u1" } }),
      query: { format: "ndjson" },
    });
    expect(
      (await file.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).id),
    ).toEqual([mine?.id]);
    expect((await audit.query({ action: "audit_log.exported" })).events[0]?.actor).toMatchObject({ id: "u1" });
    // It sees the query, as the instance's would, and refusing still refuses.
    const seen: unknown[] = [];
    await audit.api.feed({
      authorize: (_request, query) => {
        seen.push(query);
        return { organizationId: "team_a" };
      },
      query: { action: "invoice.paid" },
    });
    expect(seen).toEqual([{ endpoint: "feed", params: {}, action: ["invoice.paid"] }]);
    await expect(audit.api.feed({ authorize: () => false })).rejects.toMatchObject({ status: 403 });
    // Without one, the instance's authorize still decides.
    await expect(audit.api.feed({ headers: {} })).rejects.toMatchObject({ status: 403 });
  });

  it("filters by whom the actor acted for, and reads a person's history with what was done for them", async () => {
    const audit = setup();
    const own = await audit.log({
      action: "invoice.paid",
      actor: { type: "user", id: "u_1" },
      organizationId: "team_a",
    });
    const agent = await audit.log({
      action: "invoice.paid",
      actor: { type: "agent", id: "agent_1", onBehalfOf: "u_1" },
      organizationId: "team_a",
    });
    const headers = { "x-team": "team_a" };
    const forThem = await audit.api.feed({ headers, query: { onBehalfOf: "u_1" } });
    expect(forThem.events.map((e) => e.id)).toEqual([agent?.id]);
    const history = await audit.api.feed({ headers, query: { actorId: "u_1", includeOnBehalfOf: true } });
    expect(history.events.map((e) => e.id)).toEqual([agent?.id, own?.id]);
    const onlyOwn = await audit.api.feed({ headers, query: { actorId: "u_1", includeOnBehalfOf: false } });
    expect(onlyOwn.events.map((e) => e.id)).toEqual([own?.id]);
  });

  it("has no api for an endpoint that isn't there", () => {
    const audit = setup();
    expect(Object.keys(audit.api).sort()).toEqual(["actions", "counts", "event", "export", "feed", "note"]);
    // @ts-expect-error no such endpoint
    expect(audit.api.missing).toBeUndefined();
  });
});
