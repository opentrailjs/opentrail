import { OpentrailError } from "./errors";
import type { AuditEvent, FieldValue, JsonObject, StoredEvent } from "./types";

/** Makes a value JSON-safe the way a database would: Dates become ISO strings. */
export function toJsonObject(value: Record<string, unknown> | undefined, field: string): JsonObject | null {
  if (value === undefined) return null;
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch (cause) {
    throw new OpentrailError("VALIDATION", `Event field "${field}" can't be stored as JSON.`, { cause });
  }
  return JSON.parse(text) as JsonObject;
}

/** The context as stored: `traceId` has its own column. */
function contextWithoutTrace(context: AuditEvent["context"]): Record<string, unknown> | undefined {
  if (!context) return undefined;
  const { traceId: _traceId, ...rest } = context;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/** Flattens an event into the columns adapters store. */
export function toStoredEvent(event: AuditEvent): StoredEvent {
  return {
    id: event.id,
    occurredAt: event.occurredAt,
    action: event.action,
    outcome: event.outcome,
    actorType: event.actor.type,
    actorId: event.actor.id,
    actorName: event.actor.name ?? null,
    onBehalfOf: event.actor.onBehalfOf ?? null,
    targetType: event.target?.type ?? null,
    targetId: event.target?.id ?? null,
    targetName: event.target?.name ?? null,
    organizationId: event.organizationId ?? null,
    traceId: event.context?.traceId ?? null,
    idempotencyKey: event.idempotencyKey ?? null,
    changes: toJsonObject(event.changes, "changes"),
    context: toJsonObject(contextWithoutTrace(event.context), "context"),
    metadata: toJsonObject(event.metadata, "metadata"),
    schemaVersion: event.schemaVersion,
    ...(event.fields && Object.keys(event.fields).length > 0 ? { fields: { ...event.fields } } : {}),
  };
}

/** Turns a stored row back into an event. */
export function fromStoredEvent<A extends string = string>(row: StoredEvent): AuditEvent<A> {
  const event: AuditEvent<A> = {
    id: row.id,
    occurredAt: row.occurredAt,
    action: row.action as A,
    outcome: row.outcome,
    actor: { type: row.actorType, id: row.actorId },
    schemaVersion: 1,
  };
  if (row.actorName !== null) event.actor.name = row.actorName;
  if (row.onBehalfOf !== null) event.actor.onBehalfOf = row.onBehalfOf;
  if (row.targetType !== null && row.targetId !== null) {
    event.target = { type: row.targetType, id: row.targetId };
    if (row.targetName !== null) event.target.name = row.targetName;
  }
  if (row.organizationId !== null) event.organizationId = row.organizationId;
  if (row.changes !== null) event.changes = row.changes as AuditEvent["changes"];
  if (row.context !== null || row.traceId) {
    event.context = {
      ...(row.context ?? {}),
      ...(row.traceId ? { traceId: row.traceId } : {}),
    } as AuditEvent["context"];
  }
  if (row.idempotencyKey) event.idempotencyKey = row.idempotencyKey;
  if (row.metadata !== null) event.metadata = row.metadata;
  if (row.fields) {
    const fields: Record<string, FieldValue> = {};
    for (const [k, v] of Object.entries(row.fields)) if (v !== null && v !== undefined) fields[k] = v;
    if (Object.keys(fields).length > 0) event.fields = fields;
  }
  return event;
}
