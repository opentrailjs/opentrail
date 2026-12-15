import { describe, expect, it } from "vitest";
import { type AuditEvent, hideFields } from "../../src/index";

const event: AuditEvent = {
  id: "01936a3e-0000-7000-8000-000000000000",
  occurredAt: new Date("2026-12-15T09:00:00Z"),
  action: "employee.updated",
  outcome: "success",
  actor: { type: "user", id: "u_alice", name: "Alice" },
  target: { type: "employee", id: "e_1", name: "Sara" },
  changes: { salary: { before: 100, after: 200 } },
  context: { ip: "10.0.0.7", userAgent: "Firefox" },
  metadata: { reason: "promotion", "user.email": "sara@example.com" },
  fields: { region: "eu" },
  schemaVersion: 1,
};

describe("hideFields", () => {
  it("returns the event as it is when nothing is hidden", () => {
    expect(hideFields(event, undefined)).toBe(event);
    expect(hideFields(event, [])).toBe(event);
  });

  it("never changes the event it was given", () => {
    const copy = structuredClone(event);
    hideFields(event, ["ip", "userAgent", "changes", "metadata.reason", "fields"]);
    expect(event).toEqual(copy);
  });

  it("drops a part that hiding left empty, and ignores keys that aren't there", () => {
    const shown = hideFields(event, ["ip", "userAgent", "changes.salary", "changes.title", "fields.missing"]);
    expect(shown).not.toHaveProperty("context");
    expect(shown).not.toHaveProperty("changes");
    expect(shown.fields).toEqual({ region: "eu" });
    expect(shown.actor).toEqual(event.actor);
  });

  it("takes everything after the first dot as the key", () => {
    expect(hideFields(event, ["metadata.user.email"]).metadata).toEqual({ reason: "promotion" });
  });
});
