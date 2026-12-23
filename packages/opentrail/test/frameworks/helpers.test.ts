import "reflect-metadata";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import type { CanActivate, ExecutionContext } from "@nestjs/common";
import { Controller, Get, type INestApplication, Injectable, Module, Post, UseGuards } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { initTRPC } from "@trpc/server";
import { observable, observableToPromise } from "@trpc/server/observable";
import express from "express";
import Fastify, { type FastifyRequest } from "fastify";
import { afterAll, describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { opentrailExpress } from "../../src/express";
import { opentrailFastify } from "../../src/fastify";
import { OpentrailInterceptor } from "../../src/nestjs";
import { nodeHeaders, nodeRequestContext } from "../../src/node-request";
import { opentrail } from "../../src/opentrail";
import { opentrailTrpc } from "../../src/trpc";

type User = { id: string; org: string };

declare global {
  namespace Express {
    interface Request {
      user?: User;
    }
  }
}
declare module "fastify" {
  interface FastifyRequest {
    user?: User;
  }
}
const headers = {
  "x-request-id": "r1",
  "user-agent": "test-agent",
  traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
};

function make() {
  const audit = opentrail({ database: memoryAdapter() });
  const options = {
    getActor: (req: { user?: User }) => (req.user ? { type: "user" as const, id: req.user.id } : undefined),
    getOrganizationId: async (req: { user?: User }) => req.user?.org,
    source: "api",
  };
  return { audit, options };
}

const expected = {
  actor: { type: "user", id: "u1" },
  organizationId: "org_1",
  context: { requestId: "r1", userAgent: "test-agent", source: "api", traceId: "4bf92f3577b34da6a3ce929d0e0e4736" },
};

describe("nodeRequestContext", () => {
  it("uses the framework's IP and ignores forwarded headers", () => {
    const ctx = nodeRequestContext({
      headers: { "x-forwarded-for": "1.1.1.1", "user-agent": "a", "set-cookie": ["a=1", "b=2"] },
      ip: "203.0.113.7",
    });
    expect(ctx.ip).toBe("203.0.113.7");
    expect(nodeRequestContext({ headers: {}, socket: { remoteAddress: "::1" } }).ip).toBe("::1");
    expect(nodeRequestContext({ headers: { "x-real-ip": "9.9.9.9" } }).ip).toBeUndefined();
    expect(nodeRequestContext({ headers: {}, ip: "::ffff:127.0.0.1" }).ip).toBe("::ffff:127.0.0.1");
  });

  it("reads the headers instead of req.ip when clientIp is set", () => {
    const req = { headers: { "cf-connecting-ip": "198.51.100.1" }, ip: "10.0.0.1" };
    expect(nodeRequestContext(req, { clientIp: { header: "cf-connecting-ip" } }).ip).toBe("198.51.100.1");
  });

  it("keeps repeated headers and skips ones Headers rejects", () => {
    const h = nodeHeaders({ "set-cookie": ["a=1", "b=2"], ":path": "/", bad: "line\nbreak", n: 3 });
    expect(h.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(h.get("n")).toBe("3");
    expect(new Set(h.keys())).toEqual(new Set(["n", "set-cookie"]));
  });
});

describe("opentrailExpress", () => {
  const servers: { close(): void }[] = [];
  afterAll(() => {
    for (const s of servers) s.close();
  });

  it("sets the context for the handler, after the auth middleware", async () => {
    const { audit, options } = make();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: "u1", org: "org_1" };
      next();
    });
    app.use(opentrailExpress(audit, options));
    app.post("/invoices", async (req, res) => {
      await new Promise((r) => setTimeout(r, 1));
      res.json(await audit.log({ action: "invoice.created", metadata: { body: req.body } }));
    });
    app.get("/fails", () => {
      throw new Error("handler");
    });
    const server = app.listen(0);
    servers.push(server);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await fetch(`${base}/invoices`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", "x-forwarded-for": "1.1.1.1" },
      body: JSON.stringify({ total: 5 }),
    });
    const event = await res.json();
    expect(event).toMatchObject({ ...expected, metadata: { body: { total: 5 } } });
    expect(event.context.ip).toMatch(/127\.0\.0\.1/);
    expect(audit.context()).toBeUndefined();
  });

  it("keeps the context when the body parser runs after it, with a body that arrives in parts", async () => {
    const { audit, options } = make();
    const app = express();
    app.use((req, _res, next) => {
      req.user = { id: "u1", org: "org_1" };
      next();
    });
    app.use(opentrailExpress(audit, options));
    app.use(express.json());
    app.post("/invoices", async (req, res) => {
      res.json(await audit.log({ action: "invoice.created", metadata: { body: req.body } }));
    });
    const server = app.listen(0);
    servers.push(server);
    await new Promise((r) => server.once("listening", r));
    const { port } = server.address() as AddressInfo;
    // The second part comes after the middleware has returned, so the parser reads it from the socket.
    const event = await new Promise<unknown>((resolve, reject) => {
      const req = httpRequest(
        {
          port,
          method: "POST",
          path: "/invoices",
          headers: { ...headers, "content-type": "application/json", "transfer-encoding": "chunked" },
        },
        (res) => {
          let text = "";
          res.on("data", (chunk) => {
            text += chunk;
          });
          res.on("end", () => resolve(JSON.parse(text)));
        },
      );
      req.on("error", reject);
      req.flushHeaders();
      req.write('{"total":');
      setTimeout(() => req.end("5}"), 100);
    });
    expect(event).toMatchObject({ ...expected, metadata: { body: { total: 5 } } });
  });

  it("passes an error from getActor to Express", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const mw = opentrailExpress(audit, {
      getActor: async () => {
        throw new Error("auth down");
      },
    });
    const error = await new Promise((resolve) =>
      mw({ headers: {} } as express.Request, {} as express.Response, resolve),
    );
    expect((error as Error).message).toBe("auth down");
  });
});

describe("opentrailFastify", () => {
  it("applies to every route, after the app's auth hook", async () => {
    const { audit, options } = make();
    const app = Fastify();
    app.addHook("onRequest", async (req) => {
      req.user = { id: "u1", org: "org_1" };
    });
    await app.register(opentrailFastify(audit, options));
    await app.register(async (child) => {
      child.post("/invoices", async (req) => {
        await new Promise((r) => setTimeout(r, 1));
        return audit.log({ action: "invoice.created", metadata: { body: req.body } });
      });
    });
    const res = await app.inject({
      method: "POST",
      url: "/invoices",
      headers,
      payload: { total: 5 },
      remoteAddress: "203.0.113.7",
    });
    expect(res.json()).toMatchObject({ ...expected, context: { ...expected.context, ip: "203.0.113.7" } });
    await app.close();
  });

  it("sees the user an auth hook of the route, or of its plugin, sets", async () => {
    const { audit, options } = make();
    const getActor = vi.fn(options.getActor);
    const app = Fastify();
    await app.register(opentrailFastify(audit, { ...options, getActor }));
    const signIn = async (req: FastifyRequest) => {
      req.user = { id: "u1", org: "org_1" };
    };
    const log = () => audit.log({ action: "invoice.created" });
    // An array, as @fastify/auth's docs show, a single function, and a hook of the plugin the route is in.
    app.post("/array", { preHandler: [signIn] }, log);
    app.post("/callback", { preHandler: (req, _reply, next) => void signIn(req).then(() => next()) }, log);
    await app.register(async (api) => {
      api.addHook("preHandler", signIn);
      api.post("/plugin", log);
    });
    // What a hook of the route logs has the request's context too, without the user it is about to find.
    const refuse = async () => {
      await audit.log({ action: "access.denied", outcome: "failure" });
    };
    app.post("/refused", { preHandler: [refuse, signIn] }, log);
    app.post("/early", { onRequest: signIn }, log);
    for (const url of ["/array", "/callback", "/plugin", "/refused"]) {
      const res = await app.inject({ method: "POST", url, headers, remoteAddress: "203.0.113.7" });
      const context = { ...expected.context, ip: "203.0.113.7" };
      expect(res.json(), url).toMatchObject({ ...expected, context });
    }
    const denied = (await audit.query({ action: "access.denied" })).events[0];
    expect(denied).toMatchObject({ actor: { type: "system" }, context: { ip: "203.0.113.7" } });
    // A user who is there from the start is looked up once.
    getActor.mockClear();
    await app.inject({ method: "POST", url: "/early", headers });
    expect(getActor).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("returns a 500 when getActor fails", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const app = Fastify();
    await app.register(
      opentrailFastify(audit, {
        getActor: () => {
          throw new Error("auth down");
        },
      }),
    );
    app.get("/", async () => "ok");
    expect((await app.inject({ url: "/" })).statusCode).toBe(500);
    await app.close();
  });
});

describe("OpentrailInterceptor", () => {
  let nest: INestApplication | undefined;
  afterAll(async () => {
    await nest?.close();
  });

  it("runs the controller method in the context, after guards", async () => {
    const { audit, options } = make();

    class AuthGuard implements CanActivate {
      canActivate(context: ExecutionContext) {
        context.switchToHttp().getRequest().user = { id: "u1", org: "org_1" };
        return true;
      }
    }
    Injectable()(AuthGuard);

    class InvoicesController {
      async create() {
        await new Promise((r) => setTimeout(r, 1));
        return audit.log({ action: "invoice.created" });
      }
      plain() {
        return audit.context() ?? null;
      }
    }
    const createDesc = Object.getOwnPropertyDescriptor(InvoicesController.prototype, "create");
    Post("invoices")(InvoicesController.prototype, "create", createDesc as PropertyDescriptor);
    UseGuards(AuthGuard)(InvoicesController.prototype, "create", createDesc as PropertyDescriptor);
    const plainDesc = Object.getOwnPropertyDescriptor(InvoicesController.prototype, "plain");
    Get("plain")(InvoicesController.prototype, "plain", plainDesc as PropertyDescriptor);
    Controller()(InvoicesController);

    class AppModule {}
    Module({ controllers: [InvoicesController], providers: [AuthGuard] })(AppModule);

    nest = await NestFactory.create(AppModule, { logger: false });
    nest.useGlobalInterceptors(new OpentrailInterceptor(audit, options));
    await nest.listen(0, "127.0.0.1");
    const base = await nest.getUrl();
    const res = await fetch(`${base}/invoices`, { method: "POST", headers });
    expect(await res.json()).toMatchObject(expected);
    const plain = await (await fetch(`${base}/plain`, { headers })).json();
    expect(plain).toMatchObject({ requestId: "r1", source: "api" });
    expect(plain.actor).toBeUndefined();
  });

  it("passes calls that aren't HTTP through", async () => {
    const { audit } = make();
    const interceptor = new OpentrailInterceptor(audit);
    const { of, firstValueFrom } = await import("rxjs");
    const context = {
      getType: () => "rpc",
      switchToHttp: () => {
        throw new Error("not http");
      },
    };
    expect(await firstValueFrom(interceptor.intercept(context, { handle: () => of(1) }))).toBe(1);
  });
});

describe("opentrailTrpc", () => {
  it("works as a procedure middleware, reading ctx.req", async () => {
    const { audit } = make();
    const t = initTRPC.context<{ req: Request; user?: User }>().create();
    const procedure = t.procedure.use(
      opentrailTrpc(audit, {
        getActor: (ctx) => (ctx.user ? { type: "user", id: ctx.user.id } : undefined),
        getOrganizationId: (ctx) => ctx.user?.org,
        source: "api",
      }),
    );
    const router = t.router({
      create: procedure.mutation(async ({ ctx }) => {
        await new Promise((r) => setTimeout(r, 1));
        // The middleware keeps the context type.
        const user: User | undefined = ctx.user;
        return { event: await audit.log({ action: "invoice.created" }), user };
      }),
    });
    const caller = t.createCallerFactory(router)({
      req: new Request("https://app.example/trpc", { headers: { ...headers, "x-real-ip": "203.0.113.7" } }),
      user: { id: "u1", org: "org_1" },
    });
    const { event } = await caller.create();
    expect(event).toMatchObject({ ...expected, context: { ...expected.context, ip: "203.0.113.7" } });
  });

  it("keeps the context while a subscription or a streamed answer runs", async () => {
    const { audit } = make();
    const t = initTRPC.context<{ user: User }>().create();
    const procedure = t.procedure.use(
      opentrailTrpc(audit, { getActor: (ctx) => ({ type: "user", id: ctx.user.id }), source: "api" }),
    );
    let closed: unknown;
    async function* steps() {
      try {
        yield (await audit.log({ action: "report.started" }))?.actor.id;
        await new Promise((r) => setTimeout(r, 1));
        yield (await audit.log({ action: "report.finished" }))?.actor.id;
      } finally {
        closed = audit.context()?.actor?.id;
      }
    }
    const router = t.router({
      subscription: procedure.subscription(steps),
      query: procedure.query(steps),
      // The older way to write a subscription.
      observable: procedure.subscription(() =>
        observable<string | undefined>((observer) => {
          void audit.log({ action: "report.started" }).then((event) => {
            observer.next(event?.actor.id);
            observer.complete();
          });
        }),
      ),
    });
    const caller = t.createCallerFactory(router)({ user: { id: "u1", org: "org_1" } });
    for (const start of [() => caller.subscription(), () => caller.query()]) {
      const seen: unknown[] = [];
      for await (const id of await start()) seen.push(id);
      expect(seen).toEqual(["u1", "u1"]);
      closed = undefined;
      // Someone who closes the page ends the stream early.
      for await (const _ of await start()) break;
      expect(closed).toBe("u1");
    }
    const first = await observableToPromise(await caller.observable());
    expect(first).toBe("u1");
    // Nothing leaks out of the stream.
    expect(audit.context()).toBeUndefined();
  });

  it("reads a Node request, or one from getRequest", async () => {
    const { audit } = make();
    const t = initTRPC.context<{ incoming: { headers: Record<string, string>; ip: string } }>().create();
    const router = t.router({
      ctx: t.procedure
        .use(opentrailTrpc(audit, { getRequest: (ctx) => ctx.incoming }))
        .query(() => audit.context() ?? null),
    });
    const caller = t.createCallerFactory(router)({ incoming: { headers: { "x-request-id": "r2" }, ip: "10.0.0.2" } });
    expect(await caller.ctx()).toMatchObject({ requestId: "r2", ip: "10.0.0.2" });
  });
});
