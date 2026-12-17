import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { APIError, BASE_ERROR_CODES, defineErrorCodes, type RawError } from "../../src/error-codes";
import { opentrail } from "../../src/opentrail";
import { definePlugin, type OpentrailContext, type OpentrailPlugin } from "../../src/plugin";

const APP = "http://app.test/api/audit";

const STATS_ERRORS = defineErrorCodes({
  STATS_DISABLED: "Stats are off for this team.",
  // The base code wins: a plugin can't change what FORBIDDEN means.
  FORBIDDEN: "A plugin's own words for FORBIDDEN.",
});

const stats = (options: { window: number }) =>
  definePlugin({
    id: "stats",
    options,
    $ERROR_CODES: STATS_ERRORS,
    $Infer: { Counts: {} as { action: string; count: number } },
    endpoints: {
      counts: {
        path: "/stats/counts",
        handler: ({ request }) => {
          if (request.headers.has("x-off")) throw new APIError("FORBIDDEN", STATS_ERRORS.STATS_DISABLED);
          if (request.headers.has("x-later")) {
            throw new APIError(
              503,
              { code: "STATS_BUSY", message: "Try again soon." },
              { headers: { "retry-after": "5" } },
            );
          }
          return { window: options.window };
        },
      },
    },
  });

const reader = definePlugin({
  id: "reader",
  $Infer: { Reader: {} as { name: string } },
  onRequest: async (request) => {
    if (request.headers.has("x-blocked")) throw new APIError("UNAUTHORIZED", { code: "BLOCKED", message: "Blocked." });
  },
});

function setup() {
  return opentrail({
    database: memoryAdapter(),
    authorize: () => ({ all: true }),
    logger: { warn: vi.fn() },
    plugins: [stats({ window: 7 }), reader],
  });
}

describe("defineErrorCodes", () => {
  it("makes { code, message } for each code, as Better Auth's", () => {
    expect(STATS_ERRORS.STATS_DISABLED).toEqual({ code: "STATS_DISABLED", message: "Stats are off for this team." });
    expect(String(STATS_ERRORS.STATS_DISABLED)).toBe("STATS_DISABLED");
    expectTypeOf(STATS_ERRORS.STATS_DISABLED).toEqualTypeOf<RawError<"STATS_DISABLED">>();
  });

  it("takes codes in UPPER_SNAKE_CASE only", () => {
    // @ts-expect-error a code must be upper case
    expect(() => defineErrorCodes({ statsDisabled: "x" })).toThrow(/UPPER_SNAKE_CASE/);
    // @ts-expect-error a code must be letters, digits and _
    expect(() => defineErrorCodes({ "STATS-OFF": "x" })).toThrow(/UPPER_SNAKE_CASE/);
    expect(() => defineErrorCodes({ STATS_2: "x" })).not.toThrow();
  });
});

describe("APIError", () => {
  it("answers a plugin route with its status and code, in the handler's error shape", async () => {
    const audit = setup();
    const off = await audit.handler(new Request(`${APP}/stats/counts`, { headers: { "x-off": "1" } }));
    expect(off.status).toBe(403);
    expect(await off.json()).toEqual({
      error: { code: "STATS_DISABLED", message: "Stats are off for this team." },
    });
    const later = await audit.handler(new Request(`${APP}/stats/counts`, { headers: { "x-later": "1" } }));
    expect(later.status).toBe(503);
    expect(later.headers.get("retry-after")).toBe("5");
    expect(await later.json()).toEqual({ error: { code: "STATS_BUSY", message: "Try again soon." } });
    // Not logged as a failure: the plugin meant it.
    expect(audit.options.logger?.warn).not.toHaveBeenCalled();
  });

  it("answers from onRequest too", async () => {
    const res = await setup().handler(new Request(`${APP}/stats/counts`, { headers: { "x-blocked": "1" } }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: "BLOCKED", message: "Blocked." } });
  });

  it("knows the status names, and takes a number", () => {
    expect(new APIError("BAD_REQUEST", { code: "X" }).status).toBe(400);
    expect(new APIError("NOT_FOUND", { code: "X" }).status).toBe(404);
    expect(new APIError("TOO_MANY_REQUESTS", { code: "X" }).status).toBe(429);
    expect(new APIError(418, { code: "TEAPOT", message: "No." }).message).toBe("No.");
    // A code without a message is its own message.
    expect(new APIError("CONFLICT", { code: "TAKEN" }).message).toBe("TAKEN");
    expect(() => new APIError(200, { code: "X" })).toThrow(/400 to 599/);
  });

  it("is told apart from other errors across copies of the package", () => {
    const error = new APIError("FORBIDDEN", { code: "X" });
    expect(APIError.is(error)).toBe(true);
    expect(APIError.is(new Error("x"))).toBe(false);
    expect(APIError.is(Object.assign(new Error("x"), { [Symbol.for("opentrail.api-error")]: true }))).toBe(true);
  });
});

describe("$ERROR_CODES", () => {
  it("has the handler's codes and every plugin's, the handler's winning, as in Better Auth", () => {
    const audit = setup();
    expect(audit.$ERROR_CODES.STATS_DISABLED).toEqual(STATS_ERRORS.STATS_DISABLED);
    expect(audit.$ERROR_CODES.FORBIDDEN).toEqual(BASE_ERROR_CODES.FORBIDDEN);
    expect(audit.$ERROR_CODES.TOO_MANY_REQUESTS.message).toBe("Too many requests. Please try again later.");
    expectTypeOf(audit.$ERROR_CODES.STATS_DISABLED).toEqualTypeOf<RawError<"STATS_DISABLED">>();
    expectTypeOf(audit.$ERROR_CODES.INVALID_ORIGIN).toEqualTypeOf<RawError<"INVALID_ORIGIN">>();
  });

  it("is what the handler answers with", async () => {
    const audit = opentrail({ database: memoryAdapter(), authorize: () => null, logger: { warn: vi.fn() } });
    const res = await audit.handler(new Request(`${APP}/feed`));
    expect(await res.json()).toEqual({ error: BASE_ERROR_CODES.FORBIDDEN });
  });
});

describe("a plugin's options and $Infer", () => {
  it("getPlugin finds a plugin by id, with its options typed", async () => {
    let found: ReturnType<typeof stats> | undefined;
    const probe = definePlugin({
      id: "probe",
      init: (ctx: OpentrailContext) => {
        // The plugin's type, given; or from OpentrailPluginRegistry, which a plugin package adds to.
        found = ctx.getPlugin<ReturnType<typeof stats>>("stats");
        expectTypeOf(found?.options).toEqualTypeOf<{ window: number } | undefined>();
        expectTypeOf(ctx.getPlugin("anything")).toEqualTypeOf<OpentrailPlugin | undefined>();
        expect(ctx.hasPlugin("stats")).toBe(true);
        expect(ctx.hasPlugin("nothing")).toBe(false);
      },
    });
    const audit = opentrail({ database: memoryAdapter(), plugins: [stats({ window: 7 }), probe] });
    await audit.log({ action: "x.y" });
    expect(found?.options).toEqual({ window: 7 });
  });

  it("merges every plugin's $Infer into audit.$Infer", () => {
    const audit = setup();
    expectTypeOf(audit.$Infer.Counts).toEqualTypeOf<{ action: string; count: number }>();
    expectTypeOf(audit.$Infer.Reader).toEqualTypeOf<{ name: string }>();
    expectTypeOf<(typeof audit.$Infer.Event)["action"]>().toBeString();
    // No plugin with $Infer: the base types alone.
    const plain = opentrail({ database: memoryAdapter() });
    expectTypeOf(plain.$Infer).toEqualTypeOf<{
      Event: typeof plain.$Infer.Event;
      Action: typeof plain.$Infer.Action;
    }>();
  });
});
