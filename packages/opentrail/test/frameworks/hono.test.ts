import { type Context, Hono } from "hono";
import { describe, expect, it } from "vitest";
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
