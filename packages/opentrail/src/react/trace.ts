import type { AuditEvent } from "../index";

/** One entry of a grouped feed: a single event, or every loaded event of one trace. */
export interface ActivityGroup<A extends string = string> {
  /** The trace the events share. Left out for an event that stands alone. */
  traceId?: string;
  /** Oldest first, so a trace reads as a story: what started it, then what followed. */
  events: AuditEvent<A>[];
  /** The newest event's time: where the group sits in the feed. */
  latestAt: Date;
}

/**
 * Groups a feed by trace. The events of one trace, such as an API call and
 * the queue jobs it started, become one entry where the newest of them sits,
 * and read oldest first inside it. Events without a trace id stand alone.
 * A trace split over two pages joins up once the next page is loaded.
 *
 * ```ts
 * const groups = groupByTrace(feed.events);
 * ```
 */
export function groupByTrace<A extends string>(events: readonly AuditEvent<A>[]): ActivityGroup<A>[] {
  const groups: ActivityGroup<A>[] = [];
  const byTrace = new Map<string, ActivityGroup<A>>();
  for (const event of events) {
    const traceId = event.context?.traceId;
    if (!traceId) {
      groups.push({ events: [event], latestAt: event.occurredAt });
      continue;
    }
    const group = byTrace.get(traceId);
    if (group) {
      group.events.push(event);
      if (event.occurredAt > group.latestAt) group.latestAt = event.occurredAt;
      continue;
    }
    const created: ActivityGroup<A> = { traceId, events: [event], latestAt: event.occurredAt };
    byTrace.set(traceId, created);
    groups.push(created);
  }
  for (const group of byTrace.values()) {
    // Ids are UUIDv7, so they sort by time, and two events in one millisecond keep their order.
    group.events.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  return groups;
}
