import { describe, expect, it } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { datadogSink } from "../../src/datadog";
import { kafkaSink } from "../../src/kafka";
import { opentrail } from "../../src/opentrail";
import type { OpentrailPlugin } from "../../src/plugin";
import { rabbitSink } from "../../src/rabbitmq";
import { s3Sink } from "../../src/s3";
import { splunkSink } from "../../src/splunk";
import { webhookSink } from "../../src/webhook";

type Options = { onRejected?: "stop" | "skip"; fetch?: typeof fetch; retry?: { base: 0 } };

const credentials = { accessKeyId: "id", secretAccessKey: "key" };
const sinks: [string, (options: Options) => OpentrailPlugin][] = [
  ["webhookSink", (o) => webhookSink({ url: "https://acme.test/hook", ...o })],
  ["datadogSink", (o) => datadogSink({ apiKey: "key", ...o })],
  ["splunkSink", (o) => splunkSink({ url: "https://splunk.acme.test:8088", token: "token", ...o })],
  ["s3Sink", (o) => s3Sink({ bucket: "acme-audit", region: "eu-west-1", credentials, ...o })],
  ["kafkaSink", (o) => kafkaSink({ producer: { send: async () => {} }, topic: "audit", ...o } as never)],
  ["rabbitSink", (o) => rabbitSink({ channel: () => ({}), exchange: "audit", ...o } as never)],
];

describe("the built-in sinks", () => {
  it.each(sinks)("%s takes onRejected", (_, make) => {
    expect(make({ onRejected: "skip" }).sink?.onRejected).toBe("skip");
    expect(make({}).sink?.onRejected).toBeUndefined();
  });

  it("goes past an event the receiver refuses for good, and keeps a dead letter", async () => {
    const got: string[] = [];
    const receiver = async (_: unknown, init?: RequestInit) => {
      const { events } = JSON.parse(String(init?.body)) as { events: { action: string }[] };
      if (events.some((e) => e.action === "invoice.poison")) return new Response("no", { status: 422 });
      got.push(...events.map((e) => e.action));
      return new Response(null, { status: 204 });
    };
    const sink = (onRejected?: "skip") =>
      webhookSink({ url: "https://acme.test/hook", fetch: receiver as typeof fetch, retry: { base: 0 }, onRejected });
    const run = async (plugin: OpentrailPlugin) => {
      got.length = 0;
      const audit = opentrail({ database: memoryAdapter(), plugins: [plugin], logger: { warn: () => {} } });
      for (const action of ["invoice.created", "invoice.poison", "invoice.paid"]) await audit.log({ action });
      return { audit, report: (await audit.deliver()).sinks[0] };
    };

    const skipping = await run(sink("skip"));
    expect(skipping.report).toMatchObject({ sent: 2, skipped: 1, caughtUp: true });
    expect(got).toEqual(["invoice.created", "invoice.paid"]);
    expect((await skipping.audit.deadLetters()).letters).toMatchObject([{ sink: "webhook", resentAt: null }]);

    // By default the sink stops there, so nothing is lost without anyone knowing.
    const stopping = await run(sink());
    expect(stopping.report).toMatchObject({ sent: 1, caughtUp: false });
    expect(got).toEqual(["invoice.created"]);
  });
});
