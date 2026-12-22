import { OpentrailError } from "../errors";
import type { EventFormat } from "../plugin";
import type { ActorType, AuditEvent } from "../types";
import { verbOf } from "../verbs";

// Formats turn an event into a shape another tool already reads. Sinks take
// one as their `format` option:
//
//   webhookSink({ url, format: ocsf({ product: { name: "Acme Billing" } }) })
//
// They are plain functions with no dependencies, so an app that doesn't
// import this path doesn't carry them.

/** The OCSF version the events follow. */
export const OCSF_VERSION = "1.6.0";

const ACCOUNT_CHANGE = 3001;
const AUTHENTICATION = 3002;
const ENTITY_MANAGEMENT = 3004;
const IAM_CATEGORY = 3;
const CLASS_NAMES: Record<number, string> = {
  [ACCOUNT_CHANGE]: "Account Change",
  [AUTHENTICATION]: "Authentication",
  [ENTITY_MANAGEMENT]: "Entity Management",
};

/**
 * Account events, as the Better Auth plugin names them: the OCSF class and
 * activity each belongs to. Every other action is Entity Management.
 */
const ACCOUNT_ACTIONS: Record<string, { class_uid: number; activity_id: number; activity_name: string }> = {
  "user.signed_in": { class_uid: AUTHENTICATION, activity_id: 1, activity_name: "Logon" },
  "user.signed_out": { class_uid: AUTHENTICATION, activity_id: 2, activity_name: "Logoff" },
  // Ending someone's session, theirs or by an admin, signs them out.
  "user.session_revoked": { class_uid: AUTHENTICATION, activity_id: 2, activity_name: "Logoff" },
  "user.impersonation_started": { class_uid: AUTHENTICATION, activity_id: 7, activity_name: "Account Switch" },
  "user.impersonation_stopped": { class_uid: AUTHENTICATION, activity_id: 7, activity_name: "Account Switch" },
  "user.signed_up": { class_uid: ACCOUNT_CHANGE, activity_id: 1, activity_name: "Create" },
  "user.password_changed": { class_uid: ACCOUNT_CHANGE, activity_id: 3, activity_name: "Password Change" },
  "user.password_reset": { class_uid: ACCOUNT_CHANGE, activity_id: 4, activity_name: "Password Reset" },
  "user.deleted": { class_uid: ACCOUNT_CHANGE, activity_id: 6, activity_name: "Delete" },
  "user.two_factor_enabled": { class_uid: ACCOUNT_CHANGE, activity_id: 10, activity_name: "MFA Factor Enable" },
  "user.two_factor_disabled": { class_uid: ACCOUNT_CHANGE, activity_id: 11, activity_name: "MFA Factor Disable" },
  "user.banned": { class_uid: ACCOUNT_CHANGE, activity_id: 5, activity_name: "Disable" },
  "user.unbanned": { class_uid: ACCOUNT_CHANGE, activity_id: 2, activity_name: "Enable" },
  "user.password_set": { class_uid: ACCOUNT_CHANGE, activity_id: 3, activity_name: "Password Change" },
  "user.role_changed": { class_uid: ACCOUNT_CHANGE, activity_id: 99, activity_name: "Other" },
  // A passkey is a way to prove who you are: OCSF's closest activities are the MFA factor ones.
  "user.passkey_added": { class_uid: ACCOUNT_CHANGE, activity_id: 10, activity_name: "MFA Factor Enable" },
  "user.passkey_removed": { class_uid: ACCOUNT_CHANGE, activity_id: 11, activity_name: "MFA Factor Disable" },
  "user.account_linked": { class_uid: ACCOUNT_CHANGE, activity_id: 99, activity_name: "Other" },
  "user.account_unlinked": { class_uid: ACCOUNT_CHANGE, activity_id: 99, activity_name: "Other" },
};

/** OCSF activity ids for Entity Management. */
const ACTIVITIES: Record<number, string> = { 1: "Create", 2: "Read", 3: "Update", 4: "Delete", 99: "Other" };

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
    /** OCSF profiles the event follows. `ocsf()` claims none; `map` may add one with its attributes. */
    profiles?: string[];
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
  /** Entity Management: the record the event happened to. */
  entity?: { uid?: string; name?: string; type?: string };
  /** Authentication and Account Change: the user who signed in, or whose account changed. */
  user?: { uid: string; name?: string; type_id: number; type: string };
  /** Authentication: the product signed in to. */
  service?: { name: string };
  /** Authentication, for impersonation: 2 Impersonate. */
  account_switch_type_id?: number;
  account_switch_type?: string;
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
   * Changes the result for one event, for example to raise the severity of
   * some actions. Return the event to send.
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
  return verbOf(action) ?? 99;
}

/**
 * Writes each event in OCSF 1.6.0, the Open Cybersecurity Schema Framework
 * that security tools such as Splunk, Datadog, Amazon Security Lake and
 * Microsoft Sentinel read. Sign-ins, sign-outs and impersonation use the
 * Authentication class (3002), and sign-ups, password, two-factor and
 * deleted accounts Account Change (3001), with the user as `user`. Every
 * other event uses Entity Management (3004): the record the event happened
 * to is the entity, and the action's last word picks the activity
 * (`created` is Create, `updated` is Update and so on, anything else is
 * Other). What OCSF has no place for, such as the field changes, goes under
 * `unmapped`.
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
      // An account event needs its user: the user it happened to, or else the user who did it.
      const subject =
        event.target?.type === "user" ? event.target : event.actor.type === "user" ? event.actor : undefined;
      const account = subject ? ACCOUNT_ACTIONS[event.action] : undefined;
      const classUid = account?.class_uid ?? ENTITY_MANAGEMENT;
      const className = CLASS_NAMES[classUid] as string;
      const activityId = account?.activity_id ?? ocsfActivity(event.action);
      const activity = account?.activity_name ?? (ACTIVITIES[activityId] as string);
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
        class_uid: classUid,
        class_name: className,
        category_uid: IAM_CATEGORY,
        category_name: "Identity & Access Management",
        activity_id: activityId,
        activity_name: activityId === 99 ? event.action.slice(event.action.lastIndexOf(".") + 1) : activity,
        type_uid: classUid * 100 + activityId,
        type_name: `${className}: ${activity}`,
        severity_id: 1,
        severity: "Informational",
        status_id: failed ? 2 : 1,
        status: failed ? "Failure" : "Success",
        time: event.occurredAt.getTime(),
        message: event.action,
        metadata: compact({
          version: OCSF_VERSION,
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
        entity: account
          ? undefined
          : event.target
            ? compact({ uid: event.target.id, name: event.target.name, type: event.target.type })
            : { name: resource },
        user:
          account && subject ? compact({ uid: subject.id, name: subject.name, type_id: 1, type: "User" }) : undefined,
        service: classUid === AUTHENTICATION ? { name: product.name } : undefined,
        account_switch_type_id: account?.activity_id === 7 ? 2 : undefined,
        account_switch_type: account?.activity_id === 7 ? "Impersonate" : undefined,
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
  /**
   * The event's trace, as the Distributed Tracing extension carries it: a W3C
   * `traceparent` with the event's trace id. Only for a W3C trace id.
   */
  traceparent?: string;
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
 * record the event happened to, and `data` the whole event. A W3C trace id
 * goes in `traceparent`, the Distributed Tracing extension, and the
 * organization in the extension `organizationid`.
 *
 * ```ts
 * webhookSink({ url, format: cloudEvents({ source: "https://billing.acme.com" }) })
 * ```
 */
/**
 * A W3C `traceparent` for the event, or `undefined` when its trace id isn't a
 * W3C one. Opentrail keeps no span id, so the event stands for one: the last
 * 16 hex digits of its id. The flags mark it sampled, so tools that follow the
 * trace keep what comes after.
 */
function traceparent(event: AuditEvent): string | undefined {
  const traceId = event.context?.traceId;
  if (!traceId || !/^[0-9a-f]{32}$/.test(traceId) || /^0+$/.test(traceId)) return undefined;
  const hex = event.id.toLowerCase().replace(/[^0-9a-f]/g, "");
  const span = hex.length >= 16 && !/^0+$/.test(hex.slice(-16)) ? hex.slice(-16) : "0000000000000001";
  return `00-${traceId}-${span}-01`;
}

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
        traceparent: traceparent(event),
        organizationid: event.organizationId,
      } as CloudEvent);
    },
  };
}

export type { EventFormat };
