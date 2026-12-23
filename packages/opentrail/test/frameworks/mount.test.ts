import "reflect-metadata";
import { Agent, createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import express from "express";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { toFastifyHandler } from "../../src/fastify";
import type { OpentrailEndpoint } from "../../src/handler";
import { toNextJsHandler } from "../../src/next";
import { toNodeHandler } from "../../src/node";
import { opentrail } from "../../src/opentrail";

/** A plugin endpoint that says what it received, to check bodies, paths and queries arrive whole. */
const echo: OpentrailEndpoint = {
  method: "POST",
  path: "/echo",
  async handler({ request }) {
    const url = new URL(request.url);
    return {
      path: url.pathname,
      search: url.search,
      body: await request.json(),
      type: request.headers.get("content-type"),
    };
  },
};

function setup() {
  const audit = opentrail({
    database: memoryAdapter(),
    authorize: () => ({ all: true }),
    plugins: [{ id: "echo", endpoints: { echo } }],
  });
  return audit;
}

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => server.close(r)));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Sends a body in two parts, as a slow client would. */
function postInParts(url: string, parts: string[]): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      let body = "";
      res.on("data", (c) => {
        body += c;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.write(parts[0]);
    setTimeout(() => req.end(parts[1]), 20);
  });
}

async function expectFeedAndEcho(base: string) {
  const feed = await fetch(`${base}/api/audit/feed?limit=1`);
  expect(feed.status).toBe(200);
  expect(await feed.json()).toMatchObject({ events: [{ action: "invoice.created" }] });
  const posted = await fetch(`${base}/api/audit/echo?x=1`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ amount: 120 }),
  });
  expect(posted.status).toBe(200);
  expect(await posted.json()).toEqual({
    path: "/api/audit/echo",
    search: "?x=1",
    body: { amount: 120 },
    type: "application/json",
  });
}

describe("toNextJsHandler", () => {
  it("gives a route every method, each served by the handler", async () => {
    const audit = setup();
    await audit.log({ action: "invoice.created" });
    const route = toNextJsHandler(audit);
    expect(Object.keys(route).sort()).toEqual(["DELETE", "GET", "OPTIONS", "PATCH", "POST", "PUT"]);
    const feed = await route.GET(new Request("http://app.test/api/audit/feed"));
    expect(await feed.json()).toMatchObject({ events: [{ action: "invoice.created" }] });
    const echoed = await route.POST(new Request("http://app.test/api/audit/echo", { method: "POST", body: '{"a":1}' }));
    expect(await echoed.json()).toMatchObject({ body: { a: 1 } });
    // A method no route takes reaches the handler, which says which ones it does.
    expect((await route.DELETE(new Request("http://app.test/api/audit/feed", { method: "DELETE" }))).status).toBe(405);
  });

  it("takes a handler function too", async () => {
    const route = toNextJsHandler(async (request) => new Response(request.method));
    expect(await (await route.PUT(new Request("http://app.test/", { method: "PUT" }))).text()).toBe("PUT");
  });
});

describe("toNodeHandler", () => {
  it("serves the feed and plugin endpoints from node:http, with a body that arrives in parts", async () => {
    const audit = setup();
    await audit.log({ action: "invoice.created" });
    const base = await listen(createServer(toNodeHandler(audit)));
    const feed = await fetch(`${base}/api/audit/feed`);
    expect(await feed.json()).toMatchObject({ events: [{ action: "invoice.created" }] });
    const { status, body } = await postInParts(`${base}/api/audit/echo`, ['{"amount":', "120}"]);
    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({ body: { amount: 120 } });
  });

  it("refuses a caller without waiting for the body", async () => {
    const audit = opentrail({
      database: memoryAdapter(),
      authorize: () => false,
      plugins: [{ id: "echo", endpoints: { echo } }],
    });
    const base = await listen(createServer(toNodeHandler(audit)));
    // A body that never ends: reading it first would hold it in memory, and hold the answer back.
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(`${base}/api/audit/echo`, { method: "POST" }, (res) => {
        resolve(res.statusCode ?? 0);
        req.destroy();
      });
      req.on("error", reject);
      req.write("x".repeat(1000));
    });
    expect(status).toBe(403);
  });

  it("answers 413 to a body over the limit, with a length or in chunks, and keeps the connection", async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    closers.push(async () => agent.destroy());
    const post = (url: string, size: number, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const body = JSON.stringify({ text: "x".repeat(size) });
        const req = httpRequest(url, { method: "POST", agent, headers }, (res) => {
          let text = "";
          res.on("data", (c) => {
            text += c;
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
        });
        req.on("error", reject);
        if (!headers["content-length"]) req.write(body.slice(0, 1000));
        req.end(headers["content-length"] ? body : body.slice(1000));
      });
    const url = `${await listen(createServer(toNodeHandler(setup())))}/api/audit/echo`;
    const mb = 1024 * 1024;
    for (const headers of [
      {} as Record<string, string>,
      { "content-length": String(2 * mb + JSON.stringify({ text: "" }).length) },
    ]) {
      const large = await post(url, 2 * mb, headers);
      expect(large.status).toBe(413);
      expect(JSON.parse(large.body)).toMatchObject({ error: { code: "PAYLOAD_TOO_LARGE" } });
      expect((await post(url, 1000)).status).toBe(200);
    }
    // The limit is an option, for an endpoint that takes more.
    const larger = await listen(createServer(toNodeHandler(setup(), { bodyLimit: 3 * mb })));
    expect((await post(`${larger}/api/audit/echo`, 2 * mb)).status).toBe(200);
  });

  it("keeps every Set-Cookie, streams a large body, and answers HEAD without one", async () => {
    const big = "x".repeat(1024 * 1024);
    const base = await listen(
      createServer(
        toNodeHandler(async (request) => {
          const headers = new Headers([
            ["set-cookie", "a=1"],
            ["set-cookie", "b=2"],
            ["x-method", request.method],
          ]);
          const stream = new ReadableStream({
            start(controller) {
              for (let i = 0; i < big.length; i += 64 * 1024) {
                controller.enqueue(new TextEncoder().encode(big.slice(i, i + 64 * 1024)));
              }
              controller.close();
            },
          });
          return new Response(stream, { status: 201, headers });
        }),
      ),
    );
    const res = await fetch(base);
    expect(res.status).toBe(201);
    expect(res.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect((await res.text()).length).toBe(big.length);
    const head = await fetch(base, { method: "HEAD" });
    expect(head.headers.get("x-method")).toBe("HEAD");
    expect(await head.text()).toBe("");
  });

  it("aborts the request's signal when the client goes away", async () => {
    let aborted: Promise<boolean> = Promise.resolve(false);
    const base = await listen(
      createServer(
        toNodeHandler(async (request) => {
          aborted = new Promise((r) => request.signal.addEventListener("abort", () => r(true)));
          return new Response(
            // A first part, then a stream that never ends, like an export of a large log.
            new ReadableStream({
              start: (controller) => controller.enqueue(new TextEncoder().encode("first")),
              pull: () => new Promise((r) => setTimeout(r, 50)),
            }),
          );
        }),
      ),
    );
    const controller = new AbortController();
    const res = await fetch(base, { signal: controller.signal });
    expect(res.status).toBe(200);
    controller.abort();
    expect(await aborted).toBe(true);
  });

  it("answers 500 when the handler throws, and keeps serving", async () => {
    let fail = true;
    const base = await listen(
      createServer(
        toNodeHandler(async () => {
          if (fail) throw new Error("boom");
          return new Response("fine");
        }),
      ),
    );
    expect((await fetch(base)).status).toBe(500);
    fail = false;
    expect(await (await fetch(base)).text()).toBe("fine");
  });

  it("works in Express after express.json(), at a route or a mount path", async () => {
    const audit = setup();
    await audit.log({ action: "invoice.created" });
    const handler = toNodeHandler(audit);
    const routed = express().use(express.json()).all("/api/audit/*splat", handler);
    const mounted = express().use(express.json()).use("/api/audit", handler);
    for (const app of [routed, mounted]) {
      const base = await listen(createServer(app));
      await expectFeedAndEcho(base);
      const { body } = await postInParts(`${base}/api/audit/echo`, ['{"amount":', "7}"]);
      expect(JSON.parse(body)).toMatchObject({ body: { amount: 7 } });
    }
  });

  it("works in NestJS, after its body parser", async () => {
    class AppModule {}
    Module({})(AppModule);
    const audit = setup();
    await audit.log({ action: "invoice.created" });
    const nest = await NestFactory.create(AppModule, { logger: false });
    nest.use("/api/audit", toNodeHandler(audit));
    await nest.listen(0, "127.0.0.1");
    closers.push(() => nest.close());
    await expectFeedAndEcho(await nest.getUrl());
  });
});

describe("toFastifyHandler", () => {
  it("serves the feed and plugin endpoints, with the body Fastify parsed", async () => {
    const audit = setup();
    await audit.log({ action: "invoice.created" });
    const app = Fastify();
    app.all("/api/audit/*", toFastifyHandler(audit));
    await app.listen({ port: 0, host: "127.0.0.1" });
    closers.push(() => app.close());
    const address = app.server.address() as AddressInfo;
    await expectFeedAndEcho(`http://127.0.0.1:${address.port}`);
    const res = await app.inject({ method: "GET", url: "/api/audit/nothing-here" });
    expect(res.statusCode).toBe(404);
  });
});
