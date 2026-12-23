import { describe, expect, expectTypeOf, it } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { createOpentrailClient, inferServer, OpentrailClientError, type OpentrailClientPlugin } from "../../src/client";
import { APIError, defineErrorCodes } from "../../src/error-codes";
import type * as explorer from "../../src/explorer";
import { opentrail } from "../../src/opentrail";
import { definePlugin } from "../../src/plugin";
import * as react from "../../src/react";

const STATS_ERRORS = defineErrorCodes({ STATS_DISABLED: "Stats are off for this team." });

const stats = definePlugin({
  id: "stats",
  $ERROR_CODES: STATS_ERRORS,
  endpoints: {
    counts: {
      path: "/stats/counts",
      handler: async ({ queryEvents, request }) => {
        if (request.headers.has("x-off")) throw new APIError("FORBIDDEN", STATS_ERRORS.STATS_DISABLED);
        const { events } = await queryEvents({ limit: 100 });
        return { count: events.length, newest: events[0]?.occurredAt as Date | undefined };
      },
    },
    note: {
      method: "POST",
      path: "/stats/notes/:id",
      handler: async ({ request, params }) => ({
        id: params.id as string,
        text: ((await request.json()) as { text: string }).text,
      }),
    },
  },
});

/** A client plugin, as a plugin's package would ship it next to the server plugin. */
const statsClient = () =>
  ({
    id: "stats",
    $InferServerPlugin: {} as typeof stats,
    $ERROR_CODES: STATS_ERRORS,
    getActions: ($fetch) => ({
      stats: { counts: () => $fetch("/stats/counts") },
    }),
  }) satisfies OpentrailClientPlugin<typeof stats>;

function setup() {
  const audit = opentrail({ database: memoryAdapter(), plugins: [stats], authorize: () => ({ all: true }) });
  // The client talks to audit.handler, as it would over the network.
  const fetch = (url: string | URL | Request, init?: RequestInit) =>
    audit.handler(new Request(new URL(String(url), "http://app.test"), init));
  return { audit, fetch: fetch as typeof globalThis.fetch };
}

describe("opentrail/client", () => {
  it("is the client opentrail/react uses, without React", () => {
    expect(react.createOpentrailClient).toBe(createOpentrailClient);
    expect(react.OpentrailClientError).toBe(OpentrailClientError);
  });

  it("types $fetch by the path of a server plugin's endpoint, as the result comes over the wire", async () => {
    const { audit, fetch } = setup();
    await audit.log({ action: "invoice.paid" });
    const client = createOpentrailClient<typeof audit>({ baseURL: "/api/audit", fetch });
    const counts = await client.$fetch("/stats/counts");
    // A Date arrives as a string.
    expectTypeOf(counts).toEqualTypeOf<{ count: number; newest: string | undefined }>();
    expect(counts.count).toBe(1);
    expect(typeof counts.newest).toBe("string");
  });

  it("fills a path's :params, and needs the endpoint's method", async () => {
    const { audit, fetch } = setup();
    const client = createOpentrailClient<typeof audit>({ baseURL: "/api/audit", fetch });
    const note = await client.$fetch("/stats/notes/:id", {
      method: "POST",
      params: { id: "n 1" },
      body: { text: "hi" },
    });
    expectTypeOf(note).toEqualTypeOf<{ id: string; text: string }>();
    expect(note).toEqual({ id: "n 1", text: "hi" });
    // @ts-expect-error the endpoint takes POST
    await expect(client.$fetch("/stats/notes/:id", { params: { id: "n1" } })).rejects.toThrow();
    // @ts-expect-error the path has :id
    await expect(client.$fetch("/stats/notes/:id", { method: "POST" })).rejects.toThrow(/params.id/);
    // A path no endpoint has is still allowed, untyped.
    expectTypeOf(() => client.$fetch<{ n: number }>("/other")).returns.toEqualTypeOf<Promise<{ n: number }>>();
  });

  it("takes client plugins, as Better Auth's: $InferServerPlugin types $fetch, getActions adds methods", async () => {
    const { audit, fetch } = setup();
    await audit.log({ action: "invoice.paid" });
    // No server type needed: the client plugin brings it.
    const client = createOpentrailClient({ baseURL: "/api/audit", fetch, plugins: [statsClient()] });
    const counts = await client.stats.counts();
    expectTypeOf(counts).toEqualTypeOf<{ count: number; newest: string | undefined }>();
    expect(counts.count).toBe(1);
    expectTypeOf(() => client.$fetch("/stats/counts")).returns.toEqualTypeOf<
      Promise<{ count: number; newest: string | undefined }>
    >();
  });

  it("has $ERROR_CODES, the handler's and the plugins', to compare with error.code", async () => {
    const { fetch } = setup();
    const client = createOpentrailClient({ baseURL: "/api/audit", fetch, plugins: [statsClient()] });
    expect(client.$ERROR_CODES.STATS_DISABLED).toEqual({
      code: "STATS_DISABLED",
      message: "Stats are off for this team.",
    });
    expect(client.$ERROR_CODES.FORBIDDEN.code).toBe("FORBIDDEN");
    const error = await client.$fetch("/stats/counts", { headers: { "x-off": "1" } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpentrailClientError);
    expect((error as OpentrailClientError).code).toBe(client.$ERROR_CODES.STATS_DISABLED.code);
    expect((error as OpentrailClientError).status).toBe(403);
  });

  it("says so when something else than the audit endpoint answers, such as a login page", async () => {
    const page = () =>
      new Response("<!doctype html><title>Sign in</title>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    const answers: Record<string, () => Response> = {
      "a login page": page,
      "JSON of another API": () => Response.json({ ok: true }),
      nothing: () => new Response(null, { status: 204 }),
    };
    for (const [what, answer] of Object.entries(answers)) {
      const client = createOpentrailClient({ baseURL: "/api/audit", fetch: async () => answer() });
      for (const call of [() => client.feed(), () => client.event("e1"), () => client.actions()]) {
        const error = await call().catch((e: unknown) => e);
        expect(error, what).toBeInstanceOf(OpentrailClientError);
        expect(error, what).toMatchObject({ code: "INVALID_RESPONSE" });
        expect((error as Error).message, what).toMatch(
          /^\/api\/audit didn't answer as the audit endpoint does.*baseURL/,
        );
      }
    }
    // It would be saved as audit.csv.
    const client = createOpentrailClient({ baseURL: "/api/audit", fetch: async () => page() });
    await expect(client.download()).rejects.toMatchObject({ code: "INVALID_RESPONSE", status: 200 });
    await expect(client.$fetch("/anything")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("keeps the reason a request got no answer", async () => {
    const reason = new TypeError("Failed to fetch");
    const client = createOpentrailClient({ baseURL: "/api/audit", fetch: async () => Promise.reject(reason) });
    await expect(client.feed()).rejects.toMatchObject({ code: "NETWORK_ERROR", status: 0, cause: reason });
  });

  it("types $ERROR_CODES as it has them: the plugins' only with their client plugins, as Better Auth's", () => {
    const { audit, fetch } = setup();
    // The server's type alone can't bring the codes' values to the browser.
    const bare = createOpentrailClient<typeof audit>({ baseURL: "/api/audit", fetch });
    expectTypeOf(bare.$ERROR_CODES.TOO_MANY_REQUESTS.code).toEqualTypeOf<"TOO_MANY_REQUESTS">();
    expectTypeOf(bare.$ERROR_CODES).not.toHaveProperty("STATS_DISABLED");
    expect(bare.$ERROR_CODES).not.toHaveProperty("STATS_DISABLED");
    // With client plugins, the server's type comes as a plugin too.
    const client = createOpentrailClient({
      baseURL: "/api/audit",
      fetch,
      plugins: [inferServer<typeof audit>(), statsClient()],
    });
    expectTypeOf(client.$ERROR_CODES.STATS_DISABLED.code).toEqualTypeOf<"STATS_DISABLED">();
    expect(client.$ERROR_CODES.STATS_DISABLED.code).toBe("STATS_DISABLED");
    expectTypeOf(client.feed).toEqualTypeOf<typeof bare.feed>();
    expectTypeOf(client.$fetch).toEqualTypeOf<typeof bare.$fetch>();
  });

  it("types the feed's actions from inferServer as from the generic", async () => {
    const { audit, fetch } = setup();
    await audit.log({ action: "invoice.paid" });
    const client = createOpentrailClient({ baseURL: "/api/audit", fetch, plugins: [inferServer<typeof audit>()] });
    const { events } = await client.feed();
    expectTypeOf(events).toEqualTypeOf<(typeof audit.$Infer.Event)[]>();
    expect(events.map((e) => e.action)).toEqual(["invoice.paid"]);
  });
});

describe("opentrail/client with React", () => {
  it("is taken by ActivityFeed, useActivity and the explorer, with plugins", () => {
    const { audit, fetch } = setup();
    const typed = createOpentrailClient<typeof audit>({ baseURL: "/api/audit", fetch });
    const withPlugins = createOpentrailClient({
      baseURL: "/api/audit",
      fetch,
      plugins: [inferServer<typeof audit>(), statsClient()],
    });
    expectTypeOf(typed).toExtend<react.ActivityFeedProps["client"]>();
    expectTypeOf(withPlugins).toExtend<react.ActivityFeedProps["client"]>();
    expectTypeOf(withPlugins).toExtend<explorer.LogExplorerProps["client"]>();
    expectTypeOf(withPlugins).toExtend<react.UseActivityOptions["client"]>();
  });
});
