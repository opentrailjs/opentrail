import { describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { toNextJsHandler } from "../../src/next";
import { type OpentrailOptions, opentrail } from "../../src/opentrail";

const APP = "http://app.test";

function setup(options: Partial<OpentrailOptions> = {}) {
  return opentrail({
    database: memoryAdapter(),
    authorize: () => ({ all: true }),
    plugins: [
      { id: "notes", endpoints: { add: { method: "POST", path: "/notes", handler: () => ({ added: true }) } } },
    ],
    trustedOrigins: ["https://admin.example.com", "*.example.org", "https://*.preview.example.net"],
    ...options,
  });
}

/** A POST to the plugin endpoint, with these headers. */
const post = (headers: Record<string, string>) =>
  new Request(`${APP}/api/audit/notes`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
  });

const status = async (audit: ReturnType<typeof setup>, request: Request) => (await audit.handler(request)).status;
const code = async (audit: ReturnType<typeof setup>, request: Request) =>
  ((await (await audit.handler(request)).json()) as { error?: { code: string } }).error?.code;

describe("the CSRF check", () => {
  it("refuses a POST with cookies from an origin it doesn't trust", async () => {
    const audit = setup();
    const cookie = { cookie: "session=1" };
    expect(await status(audit, post({ ...cookie, origin: "https://evil.test" }))).toBe(403);
    expect(await code(audit, post({ ...cookie, origin: "https://evil.test" }))).toBe("INVALID_ORIGIN");
    // The app's own origin, and the trusted ones.
    expect(await status(audit, post({ ...cookie, origin: APP }))).toBe(200);
    expect(await status(audit, post({ ...cookie, origin: "https://admin.example.com" }))).toBe(200);
    // *.example.org takes any protocol; https://*.preview.example.net only https.
    expect(await status(audit, post({ ...cookie, origin: "http://a.example.org" }))).toBe(200);
    expect(await status(audit, post({ ...cookie, origin: "https://a.b.example.org" }))).toBe(200);
    expect(await status(audit, post({ ...cookie, origin: "https://pr-1.preview.example.net" }))).toBe(200);
    expect(await status(audit, post({ ...cookie, origin: "http://pr-1.preview.example.net" }))).toBe(403);
    // A look-alike host is not a subdomain.
    expect(await status(audit, post({ ...cookie, origin: "https://evilexample.org" }))).toBe(403);
    expect(await status(audit, post({ ...cookie, origin: "https://admin.example.com.evil.test" }))).toBe(403);
  });

  it("reads Referer without Origin, and refuses a POST with cookies and neither", async () => {
    const audit = setup();
    const cookie = { cookie: "session=1" };
    expect(await status(audit, post({ ...cookie, referer: "https://admin.example.com/invoices/1" }))).toBe(200);
    expect(await status(audit, post({ ...cookie, referer: "https://evil.test/page" }))).toBe(403);
    expect(await code(audit, post(cookie))).toBe("MISSING_OR_NULL_ORIGIN");
    expect(await code(audit, post({ ...cookie, origin: "null" }))).toBe("MISSING_OR_NULL_ORIGIN");
    // The browser says it came from the same origin, which a page can't fake.
    expect(await status(audit, post({ ...cookie, origin: "null", "sec-fetch-site": "same-origin" }))).toBe(200);
  });

  it("lets a POST without cookies through, as a server or a script sends it", async () => {
    const audit = setup();
    expect(await status(audit, post({ origin: "https://evil.test" }))).toBe(200);
    expect(await status(audit, post({}))).toBe(200);
  });

  it("doesn't check reads, which CORS keeps from other sites", async () => {
    const audit = setup();
    const res = await audit.handler(
      new Request(`${APP}/api/audit/feed`, { headers: { cookie: "session=1", origin: "https://evil.test" } }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("takes trustedOrigins as a function of the request", async () => {
    const audit = setup({
      trustedOrigins: (request) => (request.headers.get("x-tenant") === "acme" ? ["https://acme.test"] : []),
    });
    const cookie = { cookie: "session=1", origin: "https://acme.test" };
    expect(await status(audit, post({ ...cookie, "x-tenant": "acme" }))).toBe(200);
    expect(await status(audit, post(cookie))).toBe(403);
  });

  it("checks what the function returns as it checks a list", async () => {
    const warn = vi.fn();
    for (const pattern of ["*", "https://*", "https://a.test/path"]) {
      const audit = setup({ trustedOrigins: () => [pattern], logger: { warn } });
      const res = await audit.handler(post({ cookie: "session=1", origin: "https://evil.test" }));
      expect(res.status).toBe(500);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(String(warn.mock.lastCall)).toContain(`trustedOrigins has "${pattern}"`);
    }
  });

  it("is off with disableCSRFCheck", async () => {
    const audit = setup({ disableCSRFCheck: true });
    expect(await status(audit, post({ cookie: "session=1", origin: "https://evil.test" }))).toBe(200);
  });

  it("refuses a trustedOrigins that isn't a list of origins or a function", () => {
    const database = memoryAdapter();
    expect(() => opentrail({ database, trustedOrigins: "https://a.test" as never })).toThrow(/trustedOrigins/);
    expect(() => opentrail({ database, trustedOrigins: [""] })).toThrow(/trustedOrigins/);
    expect(() => opentrail({ database, trustedOrigins: ["https://a.test/path"] })).toThrow(/trustedOrigins/);
  });
});

describe("OPTIONS and CORS", () => {
  const preflight = (origin: string, path = "/api/audit/notes") =>
    new Request(`${APP}${path}`, {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
    });

  it("answers a preflight from a trusted origin, and only that", async () => {
    const audit = setup();
    const ok = await audit.handler(preflight("https://admin.example.com"));
    expect(ok.status).toBe(204);
    expect(Object.fromEntries(ok.headers)).toMatchObject({
      "access-control-allow-origin": "https://admin.example.com",
      "access-control-allow-credentials": "true",
      "access-control-allow-methods": "GET, POST",
      "access-control-allow-headers": "content-type",
      vary: "Origin",
    });
    const refused = await audit.handler(preflight("https://evil.test"));
    expect(refused.status).toBe(204);
    expect(refused.headers.get("access-control-allow-origin")).toBeNull();
    expect((await audit.handler(preflight("https://admin.example.com", "/elsewhere"))).status).toBe(404);
  });

  it("lets a trusted origin read the answer, and the headers the explorer needs", async () => {
    const audit = setup();
    const res = await audit.handler(
      new Request(`${APP}/api/audit/feed`, { headers: { origin: "https://admin.example.com" } }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://admin.example.com");
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
    expect(res.headers.get("access-control-expose-headers")).toContain("opentrail-next-cursor");
    expect(res.headers.get("vary")).toContain("Origin");
    // Its own origin needs no CORS headers.
    const same = await audit.handler(new Request(`${APP}/api/audit/feed`, { headers: { origin: APP } }));
    expect(same.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("keeps the headers a route exposes, the export's count and a plugin's own", async () => {
    const exposes = {
      id: "stats",
      endpoints: {
        stats: {
          path: "/stats",
          handler: () =>
            new Response("ok", { headers: { "access-control-expose-headers": "x-stats-total, Retry-After" } }),
        },
      },
    };
    const audit = setup({ plugins: [exposes] });
    const exposed = async (path: string) => {
      const headers = { origin: "https://admin.example.com" };
      const res = await audit.handler(new Request(`${APP}/api/audit${path}`, { headers }));
      expect(res.status).toBe(200);
      return res.headers.get("access-control-expose-headers")?.split(", ") ?? [];
    };
    const always = ["opentrail-next-cursor", "content-disposition", "retry-after", "x-retry-after"];
    expect((await exposed("/export?format=csv")).sort()).toEqual([...always, "opentrail-export-count"].sort());
    expect((await exposed("/stats")).sort()).toEqual([...always, "x-stats-total"].sort());
  });

  it("is served by toNextJsHandler's OPTIONS", async () => {
    const route = toNextJsHandler(setup());
    expect(Object.keys(route)).toContain("OPTIONS");
    expect((await route.OPTIONS(preflight("https://admin.example.com"))).status).toBe(204);
  });
});
