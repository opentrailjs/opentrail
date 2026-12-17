import { describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { type OpentrailOptions, opentrail } from "../../src/opentrail";
import { definePlugin, type OpentrailPlugin } from "../../src/plugin";

const APP = "http://app.test/api/audit";
const from = (path: string, init: RequestInit = {}) =>
  new Request(`${APP}${path}`, { ...init, headers: { "x-forwarded-for": "203.0.113.5", ...init.headers } });

const ping = (id: string, extra: Partial<OpentrailPlugin> = {}) =>
  definePlugin({
    id,
    endpoints: {
      // Names differ by plugin: authorize tells endpoints apart by name.
      [`${id}Ping`]: { method: "POST", path: `/${id}/ping`, handler: () => ({ from: id }) },
      [`${id}Read`]: { path: `/${id}/read`, handler: ({ request }) => ({ who: request.headers.get("x-who") }) },
    },
    ...extra,
  });

function setup(plugins: OpentrailPlugin[], options: Partial<OpentrailOptions> = {}) {
  return opentrail({
    database: memoryAdapter(),
    authorize: () => ({ all: true }),
    logger: { warn: vi.fn() },
    plugins,
    ...options,
  });
}

async function statuses(audit: { handler(r: Request): Promise<Response> }, make: () => Request, n: number) {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push((await audit.handler(make())).status);
  return out;
}

describe("a plugin's rateLimit rules", () => {
  it("limit the paths they match, as Better Auth's, over the built-in rules and under customRules", async () => {
    const stats = ping("stats", {
      rateLimit: [{ pathMatcher: (path) => path.startsWith("/stats/"), window: 60, max: 2 }],
    });
    // The first plugin with a rule for the path wins.
    const other = ping("other", {
      rateLimit: [
        { pathMatcher: (path) => path.startsWith("/stats/"), window: 60, max: 50 },
        { pathMatcher: (path) => path === "/export", window: 60, max: 1 },
      ],
    });
    const audit = setup([stats, other], { rateLimit: { enabled: true, max: 100 } });
    const post = () => from("/stats/ping", { method: "POST" });
    expect(await statuses(audit, post, 3)).toEqual([200, 200, 429]);
    // A plugin's rule is over the built-in one: one export a minute instead of 10.
    expect(await statuses(audit, () => from("/export"), 2)).toEqual([200, 429]);
    // Rules only change the limit of the paths they match.
    expect((await statuses(audit, () => from("/other/read"), 5)).every((s) => s === 200)).toBe(true);

    const custom = setup([stats], {
      rateLimit: { enabled: true, customRules: { "/stats/*": { window: 60, max: 3 } } },
    });
    expect(await statuses(custom, post, 4)).toEqual([200, 200, 200, 429]);
  });

  it("are checked when opentrail() starts", () => {
    const bad = (rule: unknown) => () => setup([ping("stats", { rateLimit: [rule] as never })]);
    expect(bad({ pathMatcher: () => true, window: 0, max: 1 })).toThrow(/stats.*rateLimit/);
    expect(bad({ pathMatcher: () => true, window: 1, max: 0.5 })).toThrow(/stats.*rateLimit/);
    expect(bad({ pathMatcher: "/stats", window: 1, max: 1 })).toThrow(/pathMatcher/);
    expect(() => setup([ping("stats", { rateLimit: {} as never })])).toThrow(/stats.*rateLimit/);
  });
});

describe("a plugin's onRequest", () => {
  it("answers in place of the handler with { response }, and later plugins don't run", async () => {
    const later = vi.fn();
    const audit = setup([
      ping("gate", {
        onRequest: async (request) =>
          request.headers.get("x-maintenance") ? { response: new Response("down", { status: 503 }) } : undefined,
      }),
      ping("later", { onRequest: async () => void later() }),
    ]);
    const res = await audit.handler(from("/gate/read", { headers: { "x-maintenance": "1" } }));
    expect(res.status).toBe(503);
    expect(await res.text()).toBe("down");
    expect(later).not.toHaveBeenCalled();
    expect((await audit.handler(from("/gate/read"))).status).toBe(200);
    expect(later).toHaveBeenCalledTimes(1);
  });

  it("changes the request with { request }, for the plugins after it and the route", async () => {
    const seen: (string | null)[] = [];
    const audit = setup([
      ping("first", {
        onRequest: async (request) => {
          const headers = new Headers(request.headers);
          headers.set("x-who", "first");
          return { request: new Request(request, { headers }) };
        },
      }),
      ping("second", {
        onRequest: async (request, ctx) => {
          seen.push(request.headers.get("x-who"));
          expect(ctx.logger).toBeDefined();
        },
      }),
    ]);
    const res = await audit.handler(from("/second/read"));
    expect(await res.json()).toEqual({ who: "first" });
    expect(seen).toEqual(["first"]);
  });

  it("runs after the rate limit, as in Better Auth, so a limited client never reaches it", async () => {
    const onRequest = vi.fn(async () => {});
    const audit = setup([ping("p", { onRequest })], { rateLimit: { enabled: true, max: 1 } });
    expect(await statuses(audit, () => from("/p/read"), 2)).toEqual([200, 429]);
    expect(onRequest).toHaveBeenCalledTimes(1);
  });

  it("runs before the origin check, so it can answer a request the check would refuse", async () => {
    const audit = setup([
      ping("hook", {
        onRequest: async (request) =>
          request.headers.get("x-signed") ? { response: Response.json({ ok: "signed" }) } : undefined,
      }),
    ]);
    const crossSite = (signed: boolean) =>
      from("/hook/ping", {
        method: "POST",
        headers: { cookie: "s=1", origin: "https://evil.test", ...(signed ? { "x-signed": "1" } : {}) },
      });
    expect((await audit.handler(crossSite(false))).status).toBe(403);
    expect(await (await audit.handler(crossSite(true))).json()).toEqual({ ok: "signed" });
  });

  it("is a 500 when it throws, logged", async () => {
    const audit = setup([
      ping("broken", {
        onRequest: async () => {
          throw new Error("boom");
        },
      }),
    ]);
    const res = await audit.handler(from("/broken/read"));
    expect(res.status).toBe(500);
    expect(audit.options.logger?.warn).toHaveBeenCalled();
  });
});

describe("a plugin's onResponse", () => {
  it("changes the response with { response }, each plugin in turn, errors too", async () => {
    const tag = (name: string) =>
      ping(name, {
        onResponse: async (response) => {
          const headers = new Headers(response.headers);
          headers.append("x-seen-by", name);
          return { response: new Response(response.body, { status: response.status, headers }) };
        },
      });
    const audit = setup([tag("one"), ping("quiet", { onResponse: async () => {} }), tag("two")]);
    const ok = await audit.handler(from("/one/read"));
    expect(ok.headers.get("x-seen-by")).toBe("one, two");
    expect(await ok.json()).toEqual({ who: null });
    const missing = await audit.handler(from("/nothing-here"));
    expect(missing.status).toBe(404);
    expect(missing.headers.get("x-seen-by")).toBe("one, two");
  });

  it("doesn't see a 429 or an answer from onRequest, as in Better Auth", async () => {
    const onResponse = vi.fn(async () => {});
    const audit = setup(
      [
        ping("p", {
          onRequest: async (request) =>
            request.headers.get("x-stop") ? { response: new Response(null, { status: 204 }) } : undefined,
          onResponse,
        }),
      ],
      { rateLimit: { enabled: true, max: 2 } },
    );
    await audit.handler(from("/p/read", { headers: { "x-stop": "1" } }));
    expect(onResponse).not.toHaveBeenCalled();
    await audit.handler(from("/p/read"));
    expect(onResponse).toHaveBeenCalledTimes(1);
    expect((await audit.handler(from("/p/read"))).status).toBe(429);
    expect(onResponse).toHaveBeenCalledTimes(1);
  });
});
