import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport as InMemoryTransportV2, McpServer as McpServerV2 } from "@modelcontextprotocol/server";
import { generateText, jsonSchema, streamText, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { defineActions } from "../../src/actions";
import { memoryAdapter } from "../../src/adapters/memory";
import { agentActions, auditTool, opentrailMcp, opentrailTools } from "../../src/agent";
import { opentrail } from "../../src/opentrail";
import type { AuditEvent } from "../../src/types";

const bot = { id: "billing-bot", name: "Billing bot" };
const user = { type: "user" as const, id: "u1", name: "Abebe" };

function make() {
  return opentrail({ database: memoryAdapter(), onError: "throw" });
}

async function events(audit: { query(): Promise<{ events: AuditEvent[] }> }) {
  return (await audit.query()).events.reverse();
}

describe("auditTool", () => {
  it("logs the call as the agent, acting for the signed-in user", async () => {
    const audit = make();
    const send = auditTool(
      audit,
      "send_invoice",
      async (args: { invoiceId: string; apiKey: string }) => {
        // Changes the tool makes are the agent's too, in the same trace.
        await audit.log({ action: "invoice.sent", target: { type: "invoice", id: args.invoiceId } });
        return { sent: true };
      },
      { agent: bot, arguments: true },
    );

    const result = await audit.withContext({ actor: user, organizationId: "org_1", requestId: "r1" }, () =>
      send({ invoiceId: "inv_1", apiKey: "sk_live_1" }),
    );
    expect(result).toEqual({ sent: true });

    const [inner, call] = await events(audit);
    const agent = { type: "agent", id: "billing-bot", name: "Billing bot", onBehalfOf: "u1" };
    expect(inner).toMatchObject({ action: "invoice.sent", actor: agent, organizationId: "org_1" });
    expect(call).toMatchObject({
      action: "tool.called",
      outcome: "success",
      actor: agent,
      organizationId: "org_1",
      context: { requestId: "r1", source: "agent" },
      metadata: { tool: "send_invoice", arguments: { invoiceId: "inv_1", apiKey: "[REDACTED]" } },
    });
    expect(call?.metadata?.durationMs).toEqual(expect.any(Number));
    expect(inner?.context?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(call?.context?.traceId).toBe(inner?.context?.traceId);
  });

  it("keeps a trace id that is already set, and the context after the call", async () => {
    const audit = make();
    const ping = auditTool(audit, "ping", () => "pong", { agent: bot });
    await audit.withContext({ actor: user, traceId: "trace_1" }, async () => {
      await ping(undefined);
      expect(audit.context()?.actor).toEqual(user);
    });
    const [call] = await events(audit);
    expect(call?.context?.traceId).toBe("trace_1");
  });

  it("logs a failure with the error and rethrows it", async () => {
    const audit = make();
    const refund = auditTool(
      audit,
      "refund",
      () => {
        throw new Error("Card declined");
      },
      { agent: bot },
    );
    await expect(refund({})).rejects.toThrow("Card declined");
    const [call] = await events(audit);
    expect(call).toMatchObject({ outcome: "failure", actor: { type: "agent", id: "billing-bot" } });
    // The message can hold what the tool was given; by default only the error's name is kept.
    expect(call?.metadata?.error).toBe("Error");
    expect(call?.actor.onBehalfOf).toBeUndefined();
  });

  it("never lets a failed log replace the tool's result or error", async () => {
    const logger = { warn: vi.fn() };
    // strictActions refuses tool.called, so every log of the call fails.
    const audit = opentrail({
      database: memoryAdapter(),
      onError: "throw",
      strictActions: true,
      actions: defineActions({ "invoice.sent": {} }),
      logger,
    });
    const ok = auditTool(audit, "ok", () => "done", { agent: bot });
    const bad = auditTool(
      audit,
      "bad",
      () => {
        throw new Error("Card declined");
      },
      { agent: bot },
    );
    await expect(ok({})).resolves.toBe("done");
    await expect(bad({})).rejects.toThrow("Card declined");
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('the "bad" tool call'), expect.any(Error));
  });

  it("logs only the reason when the database refuses the event", async () => {
    const logger = { warn: vi.fn() };
    const database = {
      ...memoryAdapter(),
      insert: async () => {
        throw Object.assign(new Error("disk full"), { detail: "Failing row contains (Sara Private)" });
      },
    };
    const audit = opentrail({ database, onError: "throw", logger });
    await expect(auditTool(audit, "ok", () => "done", { agent: bot })({})).resolves.toBe("done");
    expect(logger.warn.mock.calls).toEqual([['[opentrail] Could not record the "ok" tool call.', "disk full"]]);
  });

  it("names actions per tool, adds a target and metadata, and can leave out arguments", async () => {
    const audit = opentrail({
      database: memoryAdapter(),
      onError: "throw",
      strictActions: true,
      actions: defineActions({ ...agentActions, "invoice.sent": { target: "invoice" } }),
    });
    const options = {
      agent: () => bot,
      onBehalfOf: () => "u9",
      organizationId: () => "org_9",
      action: { send_invoice: "invoice.sent" },
      target: (call: { arguments: unknown }) => ({
        type: "invoice",
        id: (call.arguments as { id: string }).id,
      }),
      metadata: (call: { result?: unknown }) => ({ total: (call.result as { total: number }).total }),
      arguments: false,
      source: "assistant",
    };
    const send = auditTool(audit, "send_invoice", (args: { id: string }) => ({ ...args, total: 40 }), options);
    const look = auditTool(audit, "look_up", (args: { id: string }) => ({ ...args, total: 0 }), options);
    await send({ id: "inv_2" });
    await look({ id: "inv_3" });
    const [sent, looked] = await events(audit);
    expect(sent).toMatchObject({
      action: "invoice.sent",
      actor: { type: "agent", id: "billing-bot", onBehalfOf: "u9" },
      organizationId: "org_9",
      target: { type: "invoice", id: "inv_2" },
      context: { source: "assistant" },
      metadata: { tool: "send_invoice", total: 40 },
    });
    expect(sent?.metadata).not.toHaveProperty("arguments");
    expect(looked?.action).toBe("tool.called");
  });

  it("leaves arguments out unless kept, and keeps only the names listed", async () => {
    const audit = make();
    const fn = (_args: { invoiceId: string; note: string }) => true;
    const args = { invoiceId: "inv_1", note: "my password is hunter2" };
    await auditTool(audit, "plain", fn, { agent: bot })(args);
    await auditTool(audit, "listed", fn, { agent: bot, arguments: ["invoiceId", "__proto__"] })(args);
    await auditTool(audit, "all", fn, { agent: bot, arguments: true })({ invoiceId: "inv_1", note: "hi" });
    await auditTool(audit, "text", (_q: string) => true, { agent: bot, arguments: ["q"] })("free text");
    const [plain, listed, all, text] = await events(audit);
    expect(plain?.metadata).not.toHaveProperty("arguments");
    expect(listed?.metadata?.arguments).toEqual({ invoiceId: "inv_1" });
    expect(all?.metadata?.arguments).toEqual({ invoiceId: "inv_1", note: "hi" });
    expect(text?.metadata).not.toHaveProperty("arguments");
    expect(JSON.stringify([plain, listed, text])).not.toContain("hunter2");
  });

  it("stores a failed call's error name and code, not its message, unless errorMessages is on", async () => {
    const audit = make();
    const fail = () => {
      throw Object.assign(new TypeError("connect to postgres://app:hunter2@db failed"), { code: "ECONNREFUSED" });
    };
    await expect(auditTool(audit, "plain", fail, { agent: bot })({})).rejects.toThrow(TypeError);
    await expect(auditTool(audit, "told", fail, { agent: bot, errorMessages: true })({})).rejects.toThrow(TypeError);
    await expect(auditTool(audit, "text", () => Promise.reject("hunter2"), { agent: bot })({})).rejects.toBe("hunter2");
    const odd = Object.assign(new Error("x"), { name: "a name with hunter2 in it", code: "a code with spaces" });
    await expect(auditTool(audit, "odd", () => Promise.reject(odd), { agent: bot })({})).rejects.toBe(odd);
    const [plain, told, text, oddCall] = await events(audit);
    expect(plain?.metadata).toMatchObject({ error: "TypeError", errorCode: "ECONNREFUSED" });
    expect(told?.metadata).toMatchObject({
      error: "connect to postgres://app:hunter2@db failed",
      errorCode: "ECONNREFUSED",
    });
    expect(text?.metadata?.error).toBe("Error");
    // A name or code that could be free text is not kept.
    expect(oddCall?.metadata?.error).toBe("Error");
    expect(oddCall?.metadata).not.toHaveProperty("errorCode");
    expect(JSON.stringify([plain, text, oddCall])).not.toContain("hunter2");
  });

  it("leaves out arguments over 8 kB", async () => {
    const audit = make();
    const store = auditTool(audit, "store_note", (_args: { text: string }) => true, { agent: bot, arguments: true });
    await store({ text: "x".repeat(9000) });
    const [call] = await events(audit);
    expect(call?.metadata?.arguments).toBe("[left out: 9011 characters]");
  });

  it("needs an agent", async () => {
    const audit = make();
    // @ts-expect-error: agent is required, as nothing else can name the agent.
    const run = auditTool(audit, "ping", () => "pong");
    // @ts-expect-error: the same for opentrailTools.
    opentrailTools(audit, {});
    // A function that finds no agent is refused when the tool is called.
    const none = auditTool(audit, "ping", () => "pong", { agent: () => undefined });
    await expect(none(undefined)).rejects.toMatchObject({ code: "CONFIG" });
    await expect(run(undefined)).rejects.toThrow(/No agent for the "ping" tool call/);
    await expect(run(undefined)).rejects.toMatchObject({ name: "OpentrailError", code: "CONFIG" });
    expect(await events(audit)).toHaveLength(0);
  });

  it("doesn't run the tool when it can't tell who is calling, and logs nothing", async () => {
    const audit = make();
    const down = () => {
      throw new Error("directory down");
    };
    const options = [{ agent: down }, { agent: bot, onBehalfOf: down }, { agent: bot, organizationId: down }];
    for (const more of options) {
      const tool = vi.fn(() => "sent");
      const send = auditTool(audit, "send_invoice", tool, more);
      await expect(send(undefined)).rejects.toThrow("directory down");
      expect(tool).not.toHaveBeenCalled();
    }
    // A function that falls back keeps the tool running.
    const tool = vi.fn(() => "sent");
    const lookup = async (): Promise<{ id: string }> => down();
    const send = auditTool(audit, "send_invoice", tool, {
      agent: async () => (await lookup().catch(() => undefined)) ?? { id: "unknown-agent" },
    });
    expect(await send(undefined)).toBe("sent");
    expect((await events(audit)).map((e) => e.actor.id)).toEqual(["unknown-agent"]);
  });

  it("uses the agent in the context as onBehalfOf's source when a user isn't set", async () => {
    const audit = make();
    const ping = auditTool(audit, "ping", () => "pong", { agent: { id: "sub-agent" } });
    await audit.withContext({ actor: { type: "agent", id: "planner", onBehalfOf: "u1" } }, () => ping(undefined));
    const [call] = await events(audit);
    expect(call?.actor).toEqual({ type: "agent", id: "sub-agent", onBehalfOf: "u1" });
  });
});

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

function toolCallModel(toolName: string, input: unknown) {
  return new MockLanguageModelV4({
    doGenerate: {
      content: [{ type: "tool-call", toolCallId: "call_1", toolName, input: JSON.stringify(input) }],
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
      usage,
      warnings: [],
    },
    doStream: {
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "tool-call", toolCallId: "call_1", toolName, input: JSON.stringify(input) });
          controller.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage });
          controller.close();
        },
      }),
    },
  });
}

describe("opentrailTools (AI SDK)", () => {
  it("logs each tool call with the AI SDK's call id", async () => {
    const audit = make();
    const tools = opentrailTools(
      audit,
      {
        sendInvoice: tool({
          description: "Send an invoice",
          inputSchema: z.object({ id: z.string() }),
          execute: async ({ id }) => {
            await audit.log({ action: "invoice.sent", target: { type: "invoice", id } });
            return { sent: id };
          },
        }),
        // A tool without execute is passed through.
        ask: tool({ description: "Ask the user", inputSchema: z.object({ question: z.string() }) }),
      },
      { agent: { id: "support-bot" }, arguments: true },
    );
    expect(tools.ask.execute).toBeUndefined();

    const result = await audit.withContext({ actor: user }, () =>
      generateText({ model: toolCallModel("sendInvoice", { id: "inv_1" }), tools, prompt: "Send inv_1" }),
    );
    expect(result.toolResults[0]?.output).toEqual({ sent: "inv_1" });

    const [inner, call] = await events(audit);
    expect(inner).toMatchObject({ action: "invoice.sent", actor: { type: "agent", id: "support-bot" } });
    expect(call).toMatchObject({
      action: "tool.called",
      outcome: "success",
      actor: { type: "agent", id: "support-bot", onBehalfOf: "u1" },
      context: { source: "agent" },
      metadata: { tool: "sendInvoice", callId: "call_1", arguments: { id: "inv_1" } },
    });
  });

  it("keeps a streaming tool streaming, and logs when the stream ends", async () => {
    const audit = make();
    const tools = opentrailTools(
      audit,
      {
        report: tool({
          inputSchema: jsonSchema<{ month: string }>({
            type: "object",
            properties: { month: { type: "string" } },
            required: ["month"],
          }),
          async *execute({ month }) {
            yield { status: "working" as const };
            await audit.log({ action: "report.created", target: { type: "report", id: month } });
            yield { status: "done" as const, month };
          },
        }),
      },
      { agent: { id: "support-bot" } },
    );

    const result = streamText({ model: toolCallModel("report", { month: "2026-11" }), tools, prompt: "Report" });
    const outputs = (await result.toolResults).map((r) => r.output);
    expect(outputs).toEqual([{ status: "done", month: "2026-11" }]);

    const [inner, call] = await events(audit);
    expect(inner).toMatchObject({ action: "report.created", actor: { type: "agent", id: "support-bot" } });
    expect(call).toMatchObject({ action: "tool.called", outcome: "success", metadata: { tool: "report" } });
    expect(call?.context?.traceId).toBe(inner?.context?.traceId);
  });

  it("gives the model the last value of a stream that a plain function returns", async () => {
    const audit = make();
    async function* report(month: string) {
      yield { status: "working" };
      await audit.log({ action: "report.created", target: { type: "report", id: month } });
      yield { status: "done", month };
    }
    const inputSchema = jsonSchema<{ month: string }>({
      type: "object",
      properties: { month: { type: "string" } },
      required: ["month"],
    });
    for (const plain of [
      tool({ inputSchema, execute: ({ month }) => report(month) }),
      tool({ inputSchema, execute: async ({ month }) => report(month) }),
    ]) {
      const tools = opentrailTools(audit, { report: plain }, { agent: { id: "support-bot" } });
      const result = await generateText({
        model: toolCallModel("report", { month: "2026-11" }),
        tools,
        prompt: "Report",
      });
      // Without this the model got `{}`: the stream itself, as JSON.
      expect(result.toolResults.map((r) => r.output)).toEqual([{ status: "done", month: "2026-11" }]);
      const [inner, call] = (await events(audit)).slice(-2);
      expect(inner).toMatchObject({ action: "report.created", actor: { type: "agent", id: "support-bot" } });
      expect(call).toMatchObject({ action: "tool.called", outcome: "success", metadata: { tool: "report" } });
      expect(call?.context?.traceId).toBe(inner?.context?.traceId);
    }
  });

  it("logs a stream from a plain function that fails", async () => {
    const audit = make();
    async function* broken() {
      yield 1;
      throw new Error("Out of paper");
    }
    const tools = opentrailTools(audit, { report: { execute: () => broken() } }, { agent: bot });
    await expect((tools.report.execute as unknown as () => Promise<unknown>)()).rejects.toThrow("Out of paper");
    const [call] = await events(audit);
    expect(call).toMatchObject({ outcome: "failure", metadata: { error: "Error" } });
  });

  it("logs a streaming tool that fails", async () => {
    const audit = make();
    const tools = opentrailTools(
      audit,
      {
        report: {
          async *execute() {
            yield 1;
            throw new Error("Out of paper");
          },
        },
      },
      { agent: bot },
    );
    const it = (tools.report.execute as () => AsyncIterable<unknown>)()[Symbol.asyncIterator]();
    expect(await it.next()).toEqual({ value: 1, done: false });
    await expect(it.next()).rejects.toThrow("Out of paper");
    const [call] = await events(audit);
    expect(call).toMatchObject({ outcome: "failure", metadata: { error: "Error" } });
  });
});

describe("streaming tools stopped early", () => {
  it("closes the tool's stream and logs the call when the caller stops reading", async () => {
    const audit = make();
    let closed = false;
    const tools = opentrailTools(
      audit,
      {
        report: {
          async *execute() {
            try {
              yield 1;
              yield 2;
              yield 3;
            } finally {
              closed = true;
            }
          },
        },
      },
      { agent: bot },
    );
    for await (const value of (tools.report.execute as () => AsyncIterable<unknown>)()) {
      if (value === 2) break;
    }
    expect(closed).toBe(true);
    const [call] = await events(audit);
    expect(call).toMatchObject({ outcome: "success", metadata: { tool: "report", stoppedEarly: true } });
  });
});

async function connectV1(server: McpServer, clientName = "claude-desktop") {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: clientName, version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

describe("opentrailMcp (MCP SDK version 1)", () => {
  function setup(options: Parameters<typeof opentrailMcp>[2] = {}) {
    const audit = make();
    const server = opentrailMcp(audit, new McpServer({ name: "billing", version: "1.0.0" }), options);
    server.registerTool("send_invoice", { inputSchema: { id: z.string(), token: z.string() } }, async ({ id }) => {
      await audit.log({ action: "invoice.sent", target: { type: "invoice", id } });
      return { content: [{ type: "text", text: `Sent ${id}` }] };
    });
    server.registerTool("void_invoice", { inputSchema: { id: z.string() } }, async () => ({
      isError: true,
      content: [{ type: "text", text: "Invoice is already paid" }],
    }));
    server.registerTool("crash", {}, async () => {
      throw new Error("Database is down");
    });
    // The deprecated tool() form is wrapped too.
    server.tool("status", async () => ({ content: [{ type: "text", text: "ok" }] }));
    return { audit, server };
  }

  it("logs a tool call as the connected client when no agent is given", async () => {
    const { audit, server } = setup({ arguments: true });
    const client = await connectV1(server);
    const result = await client.callTool({ name: "send_invoice", arguments: { id: "inv_1", token: "t_1" } });
    expect(result.content).toEqual([{ type: "text", text: "Sent inv_1" }]);

    const [inner, call] = await events(audit);
    expect(inner).toMatchObject({
      action: "invoice.sent",
      actor: { type: "agent", id: "unverified:claude-desktop", name: "claude-desktop" },
    });
    expect(call).toMatchObject({
      action: "tool.called",
      outcome: "success",
      actor: { type: "agent", id: "unverified:claude-desktop", name: "claude-desktop" },
      context: { source: "mcp" },
      metadata: { tool: "send_invoice", arguments: { id: "inv_1", token: "[REDACTED]" } },
    });
    expect(call?.metadata?.callId).toEqual(expect.any(String));
    expect(call?.context?.traceId).toBe(inner?.context?.traceId);
  });

  it("counts isError results and thrown errors as failures", async () => {
    const { audit, server } = setup({ agent: bot });
    const client = await connectV1(server);
    const voided = await client.callTool({ name: "void_invoice", arguments: { id: "inv_1" } });
    expect(voided.isError).toBe(true);
    const crashed = await client.callTool({ name: "crash" });
    expect(crashed.isError).toBe(true);
    await client.callTool({ name: "status" });

    const [voidCall, crashCall, statusCall] = await events(audit);
    expect(voidCall).toMatchObject({
      outcome: "failure",
      actor: { id: "billing-bot", name: "Billing bot" },
      metadata: { tool: "void_invoice", error: "isError" },
    });
    expect(crashCall).toMatchObject({ outcome: "failure", metadata: { tool: "crash", error: "Error" } });
    expect(crashCall?.metadata).not.toHaveProperty("arguments");
    expect(statusCall).toMatchObject({ outcome: "success", metadata: { tool: "status" } });
  });

  it("stores the error text with errorMessages: true", async () => {
    const { audit, server } = setup({ agent: bot, errorMessages: true });
    const client = await connectV1(server);
    await client.callTool({ name: "void_invoice", arguments: { id: "inv_1" } });
    await client.callTool({ name: "crash" });
    const [voidCall, crashCall] = await events(audit);
    expect(voidCall?.metadata?.error).toBe("Invoice is already paid");
    expect(crashCall?.metadata?.error).toBe("Database is down");
  });

  it("reads the agent and the user from the access token", async () => {
    const audit = make();
    const server = opentrailMcp(audit, new McpServer({ name: "billing", version: "1.0.0" }), {
      onBehalfOf: (call) => call.auth?.extra?.userId as string | undefined,
    });
    server.registerTool("ping", {}, async () => ({ content: [{ type: "text", text: "pong" }] }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    // What a server with token auth hands to every request.
    const send = clientTransport.send.bind(clientTransport);
    clientTransport.send = (message, options) =>
      send(message, {
        ...options,
        authInfo: { token: "t", clientId: "client_42", scopes: ["invoices"], extra: { userId: "u7" } },
      });
    const client = new Client({ name: "some-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await client.callTool({ name: "ping" });
    const [call] = await events(audit);
    expect(call?.actor).toEqual({ type: "agent", id: "client_42", onBehalfOf: "u7" });
  });

  it("acts for the access token's user when nothing else names one", async () => {
    const audit = make();
    const server = opentrailMcp(audit, new McpServer({ name: "billing", version: "1.0.0" }));
    server.registerTool("ping", {}, async () => ({ content: [{ type: "text", text: "pong" }] }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const send = clientTransport.send.bind(clientTransport);
    // OAuth names the user sub; some servers put a userId in the token's extra instead.
    let extra: Record<string, unknown> = { sub: "u7" };
    clientTransport.send = (message, options) =>
      send(message, { ...options, authInfo: { token: "t", clientId: "client_42", scopes: [], extra } });
    const client = new Client({ name: "some-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await client.callTool({ name: "ping" });
    extra = { userId: "u8" };
    await client.callTool({ name: "ping" });
    extra = { sub: 42 };
    await client.callTool({ name: "ping" });
    const calls = await events(audit);
    expect(calls.map((c) => c.actor)).toEqual([
      { type: "agent", id: "client_42", onBehalfOf: "u7" },
      { type: "agent", id: "client_42", onBehalfOf: "u8" },
      { type: "agent", id: "client_42" },
    ]);
  });

  it("wraps a server once", async () => {
    const audit = make();
    const server = new McpServer({ name: "billing", version: "1.0.0" });
    opentrailMcp(audit, server, { agent: bot });
    opentrailMcp(audit, server, { agent: bot });
    server.registerTool("ping", {}, async () => ({ content: [{ type: "text", text: "pong" }] }));
    const client = await connectV1(server);
    await client.callTool({ name: "ping" });
    expect(await events(audit)).toHaveLength(1);
  });
});

describe("a tool changed while the MCP server runs", () => {
  const reply = (text: string) => async () => ({ content: [{ type: "text" as const, text }] });
  const servers = {
    "version 1": async () => {
      const audit = make();
      const server = opentrailMcp(audit, new McpServer({ name: "billing", version: "1.0.0" }), { agent: bot });
      return { audit, tool: server.registerTool("ping", {}, reply("one")), client: () => connectV1(server) };
    },
    "version 1, tool()": async () => {
      const audit = make();
      const server = opentrailMcp(audit, new McpServer({ name: "billing", version: "1.0.0" }), { agent: bot });
      return { audit, tool: server.tool("ping", reply("one")), client: () => connectV1(server) };
    },
    "version 2": async () => {
      const audit = make();
      const server = opentrailMcp(audit, new McpServerV2({ name: "billing", version: "2.0.0" }), { agent: bot });
      return {
        audit,
        tool: server.registerTool("ping", {}, reply("one")),
        client: async () => {
          const [clientTransport, serverTransport] = InMemoryTransportV2.createLinkedPair();
          const client = new Client({ name: "claude-desktop", version: "1.0.0" });
          await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
          return client;
        },
      };
    },
  };

  it.each(Object.entries(servers))("is still logged, by its new name (%s)", async (_version, setup) => {
    const { audit, tool, client: connect } = await setup();
    const client = await connect();
    const call = async (name: string) => (await client.callTool({ name })).content;
    tool.update({ callback: reply("two") });
    expect(await call("ping")).toEqual([{ type: "text", text: "two" }]);
    tool.update({ name: "pong" });
    await call("pong");
    tool.update({ name: "pang", callback: reply("three") });
    expect(await call("pang")).toEqual([{ type: "text", text: "three" }]);
    // The server's own disable() and enable() go through update() too.
    tool.disable();
    tool.enable();
    await call("pang");
    expect((await events(audit)).map((e) => e.metadata?.tool)).toEqual(["ping", "pong", "pang", "pang"]);
  });
});

describe("opentrailMcp (MCP SDK version 2)", () => {
  it("logs tool calls on a @modelcontextprotocol/server McpServer", async () => {
    const audit = make();
    const server = opentrailMcp(audit, new McpServerV2({ name: "billing", version: "2.0.0" }), {
      agent: bot,
      arguments: true,
    });
    server.registerTool("send_invoice", { inputSchema: z.object({ id: z.string() }) }, async ({ id }) => {
      await audit.log({ action: "invoice.sent", target: { type: "invoice", id } });
      return { content: [{ type: "text", text: `Sent ${id}` }] };
    });
    server.registerTool("void_invoice", {}, async () => ({
      isError: true,
      content: [{ type: "text", text: "Invoice is already paid" }],
    }));

    const [clientTransport, serverTransport] = InMemoryTransportV2.createLinkedPair();
    const client = new Client({ name: "claude-desktop", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await audit.withContext({ actor: user }, async () => {
      await client.callTool({ name: "send_invoice", arguments: { id: "inv_1" } });
      await client.callTool({ name: "void_invoice" });
    });

    const [inner, sent, voided] = await events(audit);
    const actor = { type: "agent", id: "billing-bot", name: "Billing bot" };
    expect(inner).toMatchObject({ action: "invoice.sent", actor });
    expect(sent).toMatchObject({
      action: "tool.called",
      outcome: "success",
      actor,
      metadata: { tool: "send_invoice", arguments: { id: "inv_1" } },
    });
    expect(sent?.metadata?.callId).toEqual(expect.any(String));
    expect(voided).toMatchObject({ outcome: "failure", metadata: { error: "isError" } });
  });
});
