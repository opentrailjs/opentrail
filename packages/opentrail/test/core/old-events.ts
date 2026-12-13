import { toStoredEvent } from "../../src/stored";
import type { AuditEvent, StoredEvent } from "../../src/types";

export const DAY = 86_400_000;

/** A UUIDv7 for a time in the past. `generateId` never goes back in time, so tests build old ids here. */
export function idAt(ms: number): string {
  const hex = ms.toString(16).padStart(12, "0");
  const r = crypto.randomUUID().replace(/-/g, "");
  const variant = (8 + (Number.parseInt(r[3] as string, 16) & 3)).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${r.slice(0, 3)}-${variant}${r.slice(4, 7)}-${r.slice(7, 19)}`;
}

/**
 * `n` events from `daysAgo` days ago, one millisecond apart, oldest first,
 * ready for `adapter.insert`. Every third one is in org_1, the rest in org_2.
 */
export function oldEvents(n: number, daysAgo: number, extra: Partial<AuditEvent> = {}): StoredEvent[] {
  const start = Date.now() - daysAgo * DAY;
  return Array.from({ length: n }, (_, i) => {
    const ms = start + i;
    return toStoredEvent({
      id: idAt(ms),
      occurredAt: new Date(ms),
      action: "invoice.updated",
      outcome: "success",
      actor: { type: "user", id: `user_${i % 2}` },
      target: { type: "invoice", id: `inv_${i}` },
      organizationId: i % 3 === 0 ? "org_1" : "org_2",
      changes: { amount: { before: i, after: i + 1 } },
      schemaVersion: 1,
      ...extra,
    });
  });
}
