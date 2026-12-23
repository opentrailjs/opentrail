import { describe, expect, it } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { opentrail } from "../../src/opentrail";

const tick = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 5));

describe("context", () => {
  it("keeps the context across await", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    await audit.withContext({ actor: { type: "user", id: "u1" }, requestId: "r1" }, async () => {
      await tick();
      await tick();
      expect(audit.context()).toEqual({ actor: { type: "user", id: "u1" }, requestId: "r1" });
      const event = await audit.log({ action: "invoice.updated" });
      expect(event?.actor.id).toBe("u1");
      expect(event?.context?.requestId).toBe("r1");
    });
    expect(audit.context()).toBeUndefined();
  });

  it("does not mix parallel requests", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        audit.withContext({ actor: { type: "user", id: `u${i}` }, requestId: `r${i}` }, async () => {
          await tick();
          const e = await audit.log({ action: "invoice.updated" });
          await tick();
          return { i, actor: e?.actor.id, request: e?.context?.requestId };
        }),
      ),
    );
    for (const r of results) {
      expect(r.actor).toBe(`u${r.i}`);
      expect(r.request).toBe(`r${r.i}`);
    }
  });

  it("reads ids that are numbers as text, also in a query and in the header for another process", async () => {
    const audit = opentrail({ database: memoryAdapter(), secret: "a-secret-of-at-least-32-characters-long" });
    const context = { actor: { type: "agent" as const, id: 7, onBehalfOf: 8n }, organizationId: 9 };
    const headers = await audit.withContext(context, async () => {
      expect(audit.context()).toEqual({ actor: { type: "agent", id: "7", onBehalfOf: "8" }, organizationId: "9" });
      await audit.log({ action: "invoice.updated", target: { type: "invoice", id: 10n } });
      return audit.contextHeaders();
    });
    await audit.withHeaders(headers, () => audit.log({ action: "invoice.sent" }));
    const actions = async (q: Parameters<typeof audit.query>[0]) => (await audit.query(q)).events.map((e) => e.action);
    const both = ["invoice.sent", "invoice.updated"];
    expect(await actions({ organizationId: 9 })).toEqual(both);
    expect(await actions({ actor: { id: 7 } })).toEqual(both);
    expect(await actions({ onBehalfOf: 8n })).toEqual(both);
    expect(await actions({ target: { type: "invoice", id: 10 } })).toEqual(["invoice.updated"]);
  });

  it("merges nested contexts, inner values winning", async () => {
    const audit = opentrail({ database: memoryAdapter() });
    await audit.withContext({ actor: { type: "user", id: "u1" }, ip: "1.1.1.1" }, async () => {
      await audit.withContext({ source: "job", actor: undefined, organizationId: "org_1" }, async () => {
        expect(audit.context()).toEqual({
          actor: { type: "user", id: "u1" },
          ip: "1.1.1.1",
          source: "job",
          organizationId: "org_1",
        });
      });
    });
  });

  it("keeps two audit instances apart", async () => {
    const a = opentrail({ database: memoryAdapter() });
    const b = opentrail({ database: memoryAdapter() });
    await a.withContext({ requestId: "a" }, async () => {
      expect(b.context()).toBeUndefined();
    });
  });
});
