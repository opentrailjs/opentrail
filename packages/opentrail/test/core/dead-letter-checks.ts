import { expect } from "vitest";
import {
  type AuditEvent,
  type DeadLetterPage,
  type DeliveryReport,
  definePlugin,
  type RedeliverReport,
  type RedeliverRequest,
  rejected,
} from "../../src/index";

/** A sink that passes over what its receiver refuses: `bad.event`, until `state.strict` is false. */
export function skippingSink(id = "skipper") {
  const received: string[] = [];
  const state = { strict: true };
  const plugin = definePlugin({
    id,
    sink: {
      batchSize: 4,
      onRejected: "skip",
      retry: { base: 0 },
      async send(batch) {
        if (state.strict && batch.some((e) => e.action === "bad.event")) throw rejected("422 Unprocessable Entity");
        received.push(...batch.map((e) => e.id));
      },
    },
  });
  return { id, plugin, received, state };
}

/** What the check uses of an instance, whatever its plugins. */
interface Instance {
  log(event: { action: string; target: { type: string; id: string } }): Promise<unknown>;
  deliver(): Promise<DeliveryReport>;
  deadLetters(): Promise<DeadLetterPage>;
  redeliver(req: RedeliverRequest): Promise<RedeliverReport>;
}

/** A refused event is kept as a dead letter, read back, and sent again once the receiver takes it. */
export async function checkDeadLetters(audit: Instance, sink: ReturnType<typeof skippingSink>): Promise<void> {
  const ids: string[] = [];
  for (const action of ["a.one", "bad.event", "a.three"]) {
    ids.push(((await audit.log({ action, target: { type: "invoice", id: action } })) as AuditEvent).id);
  }
  expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 2, skipped: 1, caughtUp: true });
  expect(await audit.deadLetters()).toEqual({
    letters: [
      {
        sink: sink.id,
        eventId: ids[1],
        error: "422 Unprocessable Entity",
        skippedAt: expect.any(Date),
        resentAt: null,
      },
    ],
  });
  sink.state.strict = false;
  expect(await audit.redeliver({ sink: sink.id, events: [ids[1] as string] })).toEqual({ sent: 1, missing: [] });
  expect(sink.received).toEqual([ids[0], ids[2], ids[1]]);
  expect((await audit.deadLetters()).letters[0]?.resentAt).toBeInstanceOf(Date);
}
