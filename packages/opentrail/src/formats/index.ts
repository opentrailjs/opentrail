import { OpentrailError } from "../errors";
import type { EventFormat } from "../plugin";
import type { ActorType, AuditEvent } from "../types";

// Formats turn an event into a shape another tool already reads. Sinks take
// one as their `format` option:
//
//   webhookSink({ url, format: ocsf({ product: { name: "Acme Billing" } }) })
//
// They are plain functions with no dependencies, so an app that doesn't
// import this path doesn't carry them.

/** The OCSF version the events follow. */
export const OCSF_VERSION = "1.6.0";

const ENTITY_MANAGEMENT = 3004;
const IAM_CATEGORY = 3;

/** OCSF activity ids for Entity Management. */
const ACTIVITIES: Record<number, string> = { 1: "Create", 2: "Read", 3: "Update", 4: "Delete", 99: "Other" };

/** The last word of the action names the verb: `invoice.updated` is an update. */
const VERBS: Record<string, number> = {
  created: 1,
  added: 1,
  invited: 1,
  read: 2,
  viewed: 2,
  accessed: 2,
  exported: 2,
  downloaded: 2,
  updated: 3,
  changed: 3,
  edited: 3,
  renamed: 3,
  deleted: 4,
  removed: 4,
};

/** OCSF user type ids: 1 User, 3 System, 99 Other. */
const USER_TYPES: Record<ActorType, { type_id: number; type: string }> = {
  user: { type_id: 1, type: "User" },
  system: { type_id: 3, type: "System" },
  api_key: { type_id: 99, type: "API key" },
  agent: { type_id: 99, type: "Agent" },
};

/** One event in OCSF, as `ocsf()` writes it. Other attributes may be added by `map`. */
export interface OcsfEvent {
  class_uid: number;
  class_name: string;
  category_uid: number;
  category_name: string;
  activity_id: number;
  activity_name: string;
  type_uid: number;
  type_name: string;
  severity_id: number;
  severity: string;
  status_id: number;
  status: string;
  /** Milliseconds since 1970. */
  time: number;
  message: string;
  metadata: {
    version: string;
    profiles: string[];
    /** The Opentrail event id. */
    uid: string;
    /** The action, such as `invoice.updated`. */
    event_code: string;
    original_time: string;
    product: { name: string; vendor_name: string; version?: string };
    tenant_uid?: string;
    correlation_uid?: string;
  };
  actor: { user: { uid: string; name?: string; type_id: number; type: string } };
  entity: { uid?: string; name?: string; type?: string };
  src_endpoint?: { ip: string };
  http_request?: { uid?: string; user_agent?: string };
  /** Everything with no OCSF attribute, under Opentrail's names. */
  unmapped?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface OcsfOptions {
  /**
   * Your product, as security tools will show it. Default
   * `{ name: "Opentrail", vendorName: "Opentrail" }`.
   */
  product?: { name: string; vendorName?: string; version?: string };
  /**
   * Changes the result for one event, for example to use another class for
   * sign-ins. Return the event to send.
   */
  map?: (ocsf: OcsfEvent, event: AuditEvent) => OcsfEvent;
}

/** Drops keys whose value is `undefined`, so the JSON has no empty attributes. */
function compact<T extends object>(value: T): T {
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) if (record[key] === undefined) delete record[key];
  return value;
}

/** The activity id the action's last word stands for, or 99 (Other). */
export function ocsfActivity(action: string): number {
  return VERBS[action.slice(action.lastIndexOf(".") + 1)] ?? 99;
}

/**
 * Writes each event in OCSF 1.6.0, the Open Cybersecurity Schema Framework
 * that security tools such as Splunk, Datadog, Amazon Security Lake and
 * Microsoft Sentinel read. Every event uses the Entity Management class
 * (3004): the record the event happened to is the entity, and the action's
 * last word picks the activity (`created` is Create, `updated` is Update and
 * so on, anything else is Other). What OCSF has no place for, such as the
 * field changes, goes under `unmapped`.
 *
 * ```ts
 * kafkaSink({ producer, topic: "security-events", format: ocsf({ product: { name: "Acme Billing" } }) })
 * ```
 */
export function ocsf(options: OcsfOptions = {}): EventFormat<OcsfEvent> {
  const product = compact({
    name: options.product?.name ?? "Opentrail",
    vendor_name: options.product?.vendorName ?? options.product?.name ?? "Opentrail",
    version: options.product?.version,
  });
  if (typeof product.name !== "string" || product.name.length === 0) {
    throw new OpentrailError("CONFIG", "ocsf() needs a product name.");
  }
  return {
    id: "ocsf",
    contentType: "application/json",
    format(event) {
      const activityId = ocsfActivity(event.action);
      const activity = ACTIVITIES[activityId] as string;
      const failed = event.outcome === "failure";
      const ctx = event.context ?? {};
      const resource = event.action.slice(0, event.action.lastIndexOf(".")) || event.action;
      const unmapped = compact({
        action: event.action,
        outcome: event.outcome,
        actor_type: event.actor.type,
        on_behalf_of: event.actor.onBehalfOf,
        changes: event.changes,
        metadata: event.metadata,
        source: ctx.source,
        context_header: ctx.contextHeader,
        fields: event.fields,
        idempotency_key: event.idempotencyKey,
      } as Record<string, unknown>);
      const result: OcsfEvent = compact({
        class_uid: ENTITY_MANAGEMENT,
        class_name: "Entity Management",
        category_uid: IAM_CATEGORY,
        category_name: "Identity & Access Management",
        activity_id: activityId,
        activity_name: activityId === 99 ? event.action.slice(event.action.lastIndexOf(".") + 1) : activity,
        type_uid: ENTITY_MANAGEMENT * 100 + activityId,
        type_name: `Entity Management: ${activity}`,
        severity_id: 1,
        severity: "Informational",
        status_id: failed ? 2 : 1,
        status: failed ? "Failure" : "Success",
        time: event.occurredAt.getTime(),
        message: event.action,
        metadata: compact({
          version: OCSF_VERSION,
          // The host profile carries `actor`.
          profiles: ["host"],
          uid: event.id,
          event_code: event.action,
          original_time: event.occurredAt.toISOString(),
          product,
          tenant_uid: event.organizationId,
          correlation_uid: ctx.traceId,
        }),
        actor: {
          user: compact({ uid: event.actor.id, name: event.actor.name, ...USER_TYPES[event.actor.type] }),
        },
        entity: event.target
          ? compact({ uid: event.target.id, name: event.target.name, type: event.target.type })
          : { name: resource },
        src_endpoint: ctx.ip ? { ip: ctx.ip } : undefined,
        http_request:
          ctx.requestId || ctx.userAgent ? compact({ uid: ctx.requestId, user_agent: ctx.userAgent }) : undefined,
        unmapped,
      });
      return options.map ? options.map(result, event) : result;
    },
  };
}

/** One event as a CloudEvent, as `cloudEvents()` writes it. */
export interface CloudEvent {
  specversion: "1.0";
  id: string;
  source: string;
  type: string;
  time: string;
  subject?: string;
  datacontenttype: "application/json";
  /** The Opentrail event, with `occurredAt` as an ISO string. */
  data: Omit<AuditEvent, "occurredAt"> & { occurredAt: string };
  /** The event's trace id, so one piece of work can be followed across systems. */
  traceid?: string;
  /** The event's organization, for routing per customer. */
  organizationid?: string;
}

export interface CloudEventsOptions {
  /** The `source` attribute: who produced the event. Default `"/opentrail"`. */
  source?: string | ((event: AuditEvent) => string);
  /** Put before the action to make `type`. Default `"opentrail."`, so `invoice.updated` is `opentrail.invoice.updated`. */
  typePrefix?: string;
}

/**
 * Writes each event as a CloudEvent (version 1.0, structured JSON), the
 * envelope that queues, Knative, Azure Event Grid and many webhook receivers
 * read. `id` is the event id, `type` the action with a prefix, `subject` the
 * record the event happened to, and `data` the whole event. The trace id and
 * organization are added as the extensions `traceid` and `organizationid`.
 *
 * ```ts
 * webhookSink({ url, format: cloudEvents({ source: "https://billing.acme.com" }) })
 * ```
 */
export function cloudEvents(options: CloudEventsOptions = {}): EventFormat<CloudEvent> {
  const prefix = options.typePrefix ?? "opentrail.";
  const source = options.source ?? "/opentrail";
  if (typeof source === "string" && source.length === 0) {
    throw new OpentrailError("CONFIG", "cloudEvents() needs a non-empty source.");
  }
  return {
    id: "cloudevents",
    contentType: "application/cloudevents+json",
    format(event) {
      const time = event.occurredAt.toISOString();
      return compact({
        specversion: "1.0",
        id: event.id,
        source: typeof source === "function" ? source(event) : source,
        type: `${prefix}${event.action}`,
        time,
        subject: event.target ? `${event.target.type}/${event.target.id}` : undefined,
        datacontenttype: "application/json",
        data: { ...event, occurredAt: time },
        traceid: event.context?.traceId,
        organizationid: event.organizationId,
      } as CloudEvent);
    },
  };
}

export type { EventFormat };
