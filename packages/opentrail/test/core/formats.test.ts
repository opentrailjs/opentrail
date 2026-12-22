import { describe, expect, it } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { cloudEvents, OCSF_VERSION, ocsf, ocsfActivity } from "../../src/formats";
import { kafkaSink } from "../../src/kafka";
import { opentrail } from "../../src/opentrail";
import type { AuditEvent } from "../../src/types";

const event: AuditEvent = {
  id: "0193b1f2-7c00-7000-8000-000000000001",
  occurredAt: new Date("2026-12-13T10:00:00.123Z"),
  action: "invoice.updated",
  outcome: "success",
  actor: { type: "user", id: "user_1", name: "Abebe" },
  target: { type: "invoice", id: "inv_12", name: "INV-12" },
  changes: { amount: { before: 100, after: 120 } },
  context: { ip: "192.0.2.4", userAgent: "Firefox", requestId: "req_1", traceId: "trace_1", source: "api" },
  organizationId: "org_1",
  metadata: { reason: "typo" },
  schemaVersion: 1,
};

describe("ocsf()", () => {
  it("writes an Entity Management event with the record as the entity", () => {
    const out = ocsf({ product: { name: "Acme Billing", vendorName: "Acme", version: "2.1" } }).format(event);
    expect(out).toEqual({
      class_uid: 3004,
      class_name: "Entity Management",
      category_uid: 3,
      category_name: "Identity & Access Management",
      activity_id: 3,
      activity_name: "Update",
      type_uid: 300403,
      type_name: "Entity Management: Update",
      severity_id: 1,
      severity: "Informational",
      status_id: 1,
      status: "Success",
      time: 1797156000123,
      message: "invoice.updated",
      metadata: {
        version: OCSF_VERSION,
        uid: event.id,
        event_code: "invoice.updated",
        original_time: "2026-12-13T10:00:00.123Z",
        product: { name: "Acme Billing", vendor_name: "Acme", version: "2.1" },
        tenant_uid: "org_1",
        correlation_uid: "trace_1",
      },
      actor: { user: { uid: "user_1", name: "Abebe", type_id: 1, type: "User" } },
      entity: { uid: "inv_12", name: "INV-12", type: "invoice" },
      src_endpoint: { ip: "192.0.2.4" },
      http_request: { uid: "req_1", user_agent: "Firefox" },
      unmapped: {
        action: "invoice.updated",
        outcome: "success",
        actor_type: "user",
        changes: { amount: { before: 100, after: 120 } },
        metadata: { reason: "typo" },
        source: "api",
      },
    });
  });

  it("writes sign-ins as Authentication and account events as Account Change, with the user", () => {
    const format = ocsf({ product: { name: "Acme Billing" } }).format;
    const abebe = { type: "user" as const, id: "user_1", name: "Abebe" };
    const account = (action: string, outcome: "success" | "failure" = "success") =>
      format({
        id: event.id,
        occurredAt: event.occurredAt,
        action,
        outcome,
        actor: abebe,
        target: abebe,
        schemaVersion: 1,
      });

    const signIn = account("user.signed_in");
    expect(signIn).toMatchObject({
      class_uid: 3002,
      class_name: "Authentication",
      category_uid: 3,
      activity_id: 1,
      activity_name: "Logon",
      type_uid: 300201,
      type_name: "Authentication: Logon",
      status_id: 1,
      user: { uid: "user_1", name: "Abebe", type_id: 1, type: "User" },
      service: { name: "Acme Billing" },
      actor: { user: { uid: "user_1" } },
    });
    expect(signIn).not.toHaveProperty("entity");
    expect(account("user.signed_in", "failure")).toMatchObject({ class_uid: 3002, activity_id: 1, status_id: 2 });
    expect(account("user.signed_out")).toMatchObject({ type_uid: 300202, activity_name: "Logoff" });
    // A session someone ends is a sign-out too.
    expect(account("user.session_revoked")).toMatchObject({
      class_uid: 3002,
      type_uid: 300202,
      activity_name: "Logoff",
    });
    expect(account("user.impersonation_started")).toMatchObject({
      type_uid: 300207,
      activity_name: "Account Switch",
      account_switch_type_id: 2,
      account_switch_type: "Impersonate",
    });

    const changes: [string, number, string][] = [
      ["user.signed_up", 1, "Create"],
      ["user.password_changed", 3, "Password Change"],
      ["user.password_reset", 4, "Password Reset"],
      ["user.deleted", 6, "Delete"],
      ["user.two_factor_enabled", 10, "MFA Factor Enable"],
      ["user.two_factor_disabled", 11, "MFA Factor Disable"],
      ["user.banned", 5, "Disable"],
      ["user.unbanned", 2, "Enable"],
      ["user.password_set", 3, "Password Change"],
      ["user.passkey_added", 10, "MFA Factor Enable"],
      ["user.passkey_removed", 11, "MFA Factor Disable"],
      ["user.account_linked", 99, "account_linked"],
      ["user.account_unlinked", 99, "account_unlinked"],
      // OCSF's Other names the activity itself.
      ["user.role_changed", 99, "role_changed"],
    ];
    for (const [action, id, name] of changes) {
      const out = account(action);
      expect(out).toMatchObject({
        class_uid: 3001,
        class_name: "Account Change",
        activity_id: id,
        activity_name: name,
        type_uid: 300100 + id,
        user: { uid: "user_1" },
      });
      expect(out).not.toHaveProperty("entity");
    }
    // A user event with no user to name stays Entity Management.
    expect(
      format({
        id: event.id,
        occurredAt: event.occurredAt,
        action: "user.signed_in",
        outcome: "success",
        actor: { type: "system", id: "cron" },
        schemaVersion: 1,
      }),
    ).toMatchObject({
      class_uid: 3004,
    });
    // An account event OCSF has no activity for stays Entity Management.
    expect(account("user.email_changed")).toMatchObject({ class_uid: 3004, entity: { uid: "user_1" } });
  });

  it("picks the activity from the action's last word", () => {
    expect(["a.created", "a.viewed", "a.changed", "a.removed", "a.paid"].map(ocsfActivity)).toEqual([1, 2, 3, 4, 99]);
  });

  it("reads only its own words, not an object's built-in names", () => {
    expect(ocsfActivity("invoice.constructor")).toBe(99);
    const out = ocsf().format({
      id: event.id,
      occurredAt: event.occurredAt,
      action: "invoice.constructor",
      outcome: "success",
      actor: { type: "user", id: "user_1" },
      schemaVersion: 1,
    });
    expect(out).toMatchObject({ activity_id: 99, type_uid: 300499 });
  });

  it("leaves out what the event doesn't have, and maps failures, agents and events with no record", () => {
    const out = ocsf().format({
      id: event.id,
      occurredAt: event.occurredAt,
      action: "invoice.paid",
      outcome: "failure",
      actor: { type: "agent", id: "agent_1", onBehalfOf: "user_1" },
      schemaVersion: 1,
    });
    expect(out).toMatchObject({
      activity_id: 99,
      activity_name: "paid",
      type_uid: 300499,
      status_id: 2,
      status: "Failure",
      actor: { user: { uid: "agent_1", type_id: 99, type: "Agent" } },
      entity: { name: "invoice" },
      metadata: { product: { name: "Opentrail", vendor_name: "Opentrail" } },
      unmapped: { action: "invoice.paid", outcome: "failure", actor_type: "agent", on_behalf_of: "user_1" },
    });
    expect(out).not.toHaveProperty("src_endpoint");
    expect(out).not.toHaveProperty("http_request");
    expect(out.metadata).not.toHaveProperty("tenant_uid");
  });

  it("lets map change the result", () => {
    const out = ocsf({ map: (o, e) => ({ ...o, severity_id: e.action.startsWith("role.") ? 3 : o.severity_id }) });
    expect(out.format({ ...event, action: "role.updated" }).severity_id).toBe(3);
  });
});

describe("cloudEvents()", () => {
  it("writes a structured CloudEvent with the event as data", () => {
    const out = cloudEvents({ source: "https://billing.acme.com" }).format(event);
    expect(out).toEqual({
      specversion: "1.0",
      id: event.id,
      source: "https://billing.acme.com",
      type: "opentrail.invoice.updated",
      time: "2026-12-13T10:00:00.123Z",
      subject: "invoice/inv_12",
      datacontenttype: "application/json",
      data: { ...event, occurredAt: "2026-12-13T10:00:00.123Z" },
      organizationid: "org_1",
    });
  });

  it("carries a W3C trace id as traceparent, with the event id's last 16 hex digits as the span", () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const out = cloudEvents().format({ ...event, context: { traceId } });
    expect(out.traceparent).toBe(`00-${traceId}-8000000000000001-01`);
    expect(Object.keys(out)).not.toContain("traceid");
    // Any other trace id has no standard attribute: it stays in data.
    const other = cloudEvents().format(event);
    expect(Object.keys(other)).not.toContain("traceparent");
    expect(other.data.context?.traceId).toBe("trace_1");
  });

  it("takes a type prefix and a source per event, and leaves out empty attributes", () => {
    const format = cloudEvents({ typePrefix: "com.acme.", source: (e) => `/orgs/${e.organizationId ?? "none"}` });
    const out = format.format({ ...event, target: undefined, organizationId: undefined, context: undefined });
    expect(out).toMatchObject({ type: "com.acme.invoice.updated", source: "/orgs/none" });
    expect(Object.keys(out)).not.toContain("subject");
    expect(Object.keys(out)).not.toContain("traceparent");
    expect(format.contentType).toBe("application/cloudevents+json");
  });
});

describe("sinks with a format", () => {
  it("kafkaSink writes the formatted event and its content type", async () => {
    type Sent = { topic: string; messages: { value: string; headers?: Record<string, string> }[] };
    const sent: Sent[] = [];
    const producer = {
      async send(r: Sent) {
        sent.push(r);
      },
    };
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [kafkaSink({ producer, topic: "security", format: ocsf() })],
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created", target: { type: "invoice", id: "1" } });
    await audit.deliver();
    const message = sent[0]?.messages[0];
    expect(JSON.parse(message?.value ?? "{}")).toMatchObject({ class_uid: 3004, activity_id: 1 });
    expect(message?.headers?.["content-type"]).toBe("application/json");
  });
});
