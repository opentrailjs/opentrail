// Phase 1 check: log and query events in memory with full types.
// Run with `pnpm --filter @opentrail/example-memory-script start` (Node 22.18+ runs TypeScript directly).
import { defineActions, memoryAdapter, opentrail } from "opentrail";

const audit = opentrail({
  database: memoryAdapter(),
  actions: defineActions({
    "invoice.updated": { target: "invoice", message: "{actor} updated invoice {target}" },
    "invoice.paid": { target: "invoice" },
  }),
  redact: { keys: ["taxId"] },
});

await audit.withContext(
  { actor: { type: "user", id: "user_1", name: "Abebe" }, organizationId: "org_1", ip: "203.0.113.7" },
  async () => {
    await audit.log({
      action: "invoice.updated",
      target: { type: "invoice", id: "inv_1", name: "INV-001" },
      changes: {
        price: { before: 100, after: 120 },
        taxId: { before: "0012345", after: "0012346" },
      },
    });
    await audit.log({ action: "invoice.paid", target: { type: "invoice", id: "inv_1", name: "INV-001" } });
  },
);

const { events } = await audit.query({ target: { type: "invoice", id: "inv_1" } });
for (const e of events) {
  console.log(`${e.occurredAt.toISOString()}  ${e.actor.name ?? e.actor.id}  ${e.action}`, e.changes ?? "");
}

if (events.length !== 2 || events[1]?.changes?.taxId?.before !== "[REDACTED]") {
  throw new Error("Example check failed.");
}
console.log("OK: 2 events logged and queried; taxId redacted.");
