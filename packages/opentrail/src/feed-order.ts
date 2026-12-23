import { minIdAt } from "./id";
import type { NormalizedQuery } from "./types";

/**
 * The ids a query reads between, when the primary key serves it best: `from`
 * inclusive, `before` exclusive. `undefined` when it filters on a column whose
 * index holds the time too, such as the organization.
 *
 * An event's id starts with its time, so both orders are the same. But no
 * index starts with the time alone: by time, a query without such a filter
 * reads and sorts every event, and by id it reads the newest and stops.
 */
export function readById(q: NormalizedQuery): { from?: string; before?: string } | undefined {
  const indexed =
    q.organizationId !== undefined ||
    q.actorId !== undefined ||
    q.onBehalfOf !== undefined ||
    q.traceId !== undefined ||
    // Of several actions, the index gives each in order, not all of them together.
    q.actions?.length === 1 ||
    (q.targetType !== undefined && q.targetId !== undefined);
  if (indexed) return undefined;
  return {
    ...(q.from ? { from: minIdAt(q.from.getTime()) } : {}),
    ...(q.to ? { before: minIdAt(q.to.getTime()) } : {}),
  };
}
