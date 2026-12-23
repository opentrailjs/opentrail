import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as client from "../../src/client";
import { defineActions, describeEvent, formatEvent, memoryAdapter, opentrail } from "../../src/index";
import * as react from "../../src/react";

describe("the feed's sentences without React", () => {
  it("are in opentrail, for a Server Component or an email", async () => {
    const actions = defineActions({ "invoice.paid": { target: "invoice", message: "{actor} paid {target}" } });
    const audit = opentrail({ database: memoryAdapter(), actions, authorize: () => ({ all: true }) });
    await audit.log({
      action: "invoice.paid",
      actor: { type: "user", id: "u1", name: "Abebe" },
      target: { type: "invoice", id: "inv_1", name: "INV-1" },
    });
    // With the actions given to opentrail(), or those of audit.api.feed.
    const feed = await audit.api.feed({ headers: new Headers() });
    expect(feed.events.map((event) => formatEvent(event, { actions: feed.actions }))).toEqual(["Abebe paid INV-1"]);
    const { events } = await audit.query();
    expect(events.map((event) => formatEvent(event, { actions }))).toEqual(["Abebe paid INV-1"]);
    expect(describeEvent).toBe(react.describeEvent);
  });

  it("are in opentrail/client, for Vue, Svelte and the rest", () => {
    expect(client).toMatchObject({
      actorName: react.actorName,
      describeEvent: react.describeEvent,
      formatEvent: react.formatEvent,
      formatValue: react.formatValue,
      groupByTrace: react.groupByTrace,
      humanize: react.humanize,
      relativeTime: react.relativeTime,
      targetName: react.targetName,
    });
    for (const file of ["format", "trace"]) {
      const source = readFileSync(new URL(`../../src/react/${file}.ts`, import.meta.url), "utf8");
      expect(source, "imports only types").not.toMatch(/^import (?!type )/m);
    }
  });
});
