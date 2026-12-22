import { describe, expect, it } from "vitest";
import type { AuditEvent } from "../../src/index";
import { actorName, formatEvent, formatValue, humanize, relativeTime } from "../../src/react/format";

const abebe = { type: "user" as const, id: "u_abebe", name: "Abebe" };
const sara = { type: "user" as const, id: "u_sara", name: "Sara" };

function ev(partial: Partial<AuditEvent> & Pick<AuditEvent, "action">): AuditEvent {
  return {
    id: "e1",
    occurredAt: new Date("2026-12-11T09:00:00Z"),
    outcome: "success",
    actor: abebe,
    schemaVersion: 1,
    ...partial,
  };
}

describe("formatEvent", () => {
  it("says a one-field update as a full sentence", () => {
    const e = ev({
      action: "invoice.updated",
      target: { type: "invoice", id: "inv_1", name: "INV-1" },
      changes: { price: { before: 100, after: 120 } },
    });
    expect(formatEvent(e, { showTarget: false })).toBe("Abebe changed price from 100 to 120");
    expect(formatEvent(e)).toBe("Abebe changed price on invoice INV-1 from 100 to 120");
  });

  it("names the record for other updates, or says 'the invoice' when the feed shows one record", () => {
    const e = ev({
      action: "invoice.updated",
      target: { type: "invoice", id: "inv_1" },
      changes: { price: { before: 1, after: 2 }, status: { before: "draft", after: "sent" } },
    });
    expect(formatEvent(e)).toBe("Abebe updated invoice inv_1");
    expect(formatEvent(e, { showTarget: false })).toBe("Abebe updated the invoice");
  });

  it("uses the message from defineActions first", () => {
    const e = ev({
      action: "invoice.sent",
      target: { type: "invoice", id: "1", name: "INV-1" },
      metadata: { to: "a@b.c" },
    });
    const actions = { "invoice.sent": { message: "{actor} emailed {targetType} {target} to {metadata.to}" } };
    expect(formatEvent(e, { actions })).toBe("Abebe emailed invoice INV-1 to a@b.c");
  });

  it("builds a sentence from any other action name", () => {
    expect(formatEvent(ev({ action: "report.exported" }))).toBe("Abebe exported report");
    expect(
      formatEvent(ev({ action: "invoice.payment_failed", target: { type: "invoice", id: "1", name: "INV-1" } })),
    ).toBe("Payment failed on invoice INV-1");
    expect(formatEvent(ev({ action: "job.ran", actor: { type: "system", id: "cron" } }))).toBe("System ran job");
    expect(
      formatEvent(ev({ action: "invoice.deleted", outcome: "failure", target: { type: "invoice", id: "9" } })),
    ).toBe("Failed: Abebe deleted invoice 9");
  });

  it("words the Better Auth events", () => {
    const self = { type: "user", id: abebe.id, name: "Abebe" };
    const other = { type: "user", id: sara.id, name: "Sara" };
    const cases: [Partial<AuditEvent> & Pick<AuditEvent, "action">, string][] = [
      [{ action: "user.signed_up", target: self }, "Abebe signed up"],
      [{ action: "user.signed_up", actor: sara, target: self }, "Sara created an account for Abebe"],
      [{ action: "user.signed_in", target: self }, "Abebe signed in"],
      [{ action: "user.signed_in", outcome: "failure", target: self }, "Failed sign-in for Abebe"],
      [
        { action: "user.signed_in", outcome: "failure", actor: { type: "user", id: "unknown" } },
        "Failed sign-in with an unknown email",
      ],
      [{ action: "user.signed_out", target: self }, "Abebe signed out"],
      [{ action: "user.password_changed", target: self }, "Abebe changed their password"],
      [{ action: "user.password_reset", target: self }, "Abebe reset their password"],
      [{ action: "user.email_verified", target: self }, "Abebe verified their email"],
      [{ action: "user.deleted", target: self }, "Abebe deleted their account"],
      [{ action: "user.deleted", target: other }, "Abebe deleted Sara"],
      [{ action: "user.banned", target: other }, "Abebe banned Sara"],
      [{ action: "user.unbanned", target: other }, "Abebe lifted the ban on Sara"],
      [
        { action: "user.role_changed", target: other, changes: { role: { before: "user", after: "admin" } } },
        "Abebe changed Sara's role from user to admin",
      ],
      [{ action: "user.password_set", target: self }, "Abebe set a password"],
      [{ action: "user.password_set", target: other }, "Abebe set the password of Sara"],
      [
        { action: "user.session_revoked", target: self, metadata: { sessions: "one" } },
        "Abebe ended one of their sessions",
      ],
      [
        { action: "user.session_revoked", target: self, metadata: { sessions: "others" } },
        "Abebe signed out their other sessions",
      ],
      [{ action: "user.session_revoked", target: self, metadata: { sessions: "all" } }, "Abebe signed out everywhere"],
      [
        { action: "user.session_revoked", target: other, metadata: { sessions: "one" } },
        "Abebe ended a session of Sara",
      ],
      [
        { action: "user.session_revoked", target: other, metadata: { sessions: "all" } },
        "Abebe signed Sara out everywhere",
      ],
      [
        { action: "user.account_linked", target: self, metadata: { provider: "google" } },
        "Abebe linked their google account",
      ],
      [
        { action: "user.account_unlinked", target: self, metadata: { provider: "github" } },
        "Abebe unlinked their github account",
      ],
      [{ action: "user.passkey_added", target: self, metadata: { name: "Laptop" } }, "Abebe added the passkey Laptop"],
      [{ action: "user.passkey_added", target: self }, "Abebe added a passkey"],
      [
        { action: "user.passkey_removed", target: self, metadata: { name: "Laptop" } },
        "Abebe removed the passkey Laptop",
      ],
      [
        { action: "api_key.created", target: { type: "api_key", id: "k1", name: "CI" } },
        "Abebe created the API key CI",
      ],
      [
        { action: "api_key.updated", target: { type: "api_key", id: "k1", name: "CI" } },
        "Abebe changed the API key CI",
      ],
      [
        { action: "api_key.deleted", target: { type: "api_key", id: "k1", name: "CI" } },
        "Abebe deleted the API key CI",
      ],
      [
        { action: "organization.created", target: { type: "organization", id: "o1", name: "Acme" } },
        "Abebe created the organization Acme",
      ],
      [
        {
          action: "organization.updated",
          target: { type: "organization", id: "o1", name: "Acme Inc" },
          changes: { name: { before: "Acme", after: "Acme Inc" } },
        },
        "Abebe renamed the organization from Acme to Acme Inc",
      ],
      [
        {
          action: "organization.updated",
          target: { type: "organization", id: "o1", name: "Acme" },
          changes: { logo: { before: null, after: "https://acme.example/logo.png" } },
        },
        "Abebe changed the organization Acme",
      ],
      [
        { action: "organization.deleted", target: { type: "organization", id: "o1", name: "Acme" } },
        "Abebe deleted the organization Acme",
      ],
      [
        {
          action: "organization.invitation_canceled",
          target: { type: "invitation", id: "i1", name: "sara@example.com" },
        },
        "Abebe canceled the invitation for sara@example.com",
      ],
      [
        {
          action: "organization.invitation_rejected",
          target: { type: "invitation", id: "i1", name: "abebe@example.com" },
        },
        "Abebe declined the invitation to the organization",
      ],
      [{ action: "organization.member_added", target: self }, "Abebe joined the organization"],
      [{ action: "organization.member_added", target: other }, "Abebe added Sara to the organization"],
      [
        { action: "organization.member_added", actor: { type: "system", id: "system" }, target: other },
        "System added Sara to the organization",
      ],
      [{ action: "organization.member_removed", target: other }, "Abebe removed Sara from the organization"],
      [
        { action: "organization.member_removed", target: self, metadata: { left: true } },
        "Abebe left the organization",
      ],
      [
        {
          action: "organization.member_role_changed",
          target: other,
          changes: { role: { before: "member", after: "admin" } },
        },
        "Abebe changed Sara's role from member to admin",
      ],
      [
        {
          action: "organization.invitation_sent",
          target: { type: "invitation", id: "i1", name: "sara@example.com" },
          metadata: { role: "admin" },
        },
        "Abebe invited sara@example.com as admin",
      ],
    ];
    for (const [partial, sentence] of cases) expect(formatEvent(ev(partial))).toBe(sentence);
  });

  it("names a person with no name by their id, and other actors in general", () => {
    expect(formatEvent(ev({ action: "user.signed_in", actor: { type: "user", id: "u_x" } }))).toBe(
      "User u_x signed in",
    );
    expect(formatEvent(ev({ action: "key.used", actor: { type: "api_key", id: "k" } }))).toBe("An API key used key");
  });
});

describe("formatEvent on someone's behalf", () => {
  const invoice = { type: "invoice", id: "inv_1", name: "INV-1" };
  const forAbebe = { ...sara, onBehalfOf: abebe.id };

  it("says whose behalf the actor acted on", () => {
    expect(formatEvent(ev({ action: "invoice.deleted", actor: forAbebe, target: invoice }))).toBe(
      "Sara (on behalf of user u_abebe) deleted invoice INV-1",
    );
    expect(
      formatEvent(ev({ action: "user.email_changed", actor: forAbebe, target: { ...abebe } }), { showTarget: false }),
    ).toBe("Sara (on behalf of Abebe) changed the email of Abebe");
  });

  it("says it in a message from defineActions too", () => {
    const actions = { "invoice.sent": { message: "{actor} sent invoice {target}" } };
    expect(formatEvent(ev({ action: "invoice.sent", actor: forAbebe, target: invoice }), { actions })).toBe(
      "Sara (on behalf of user u_abebe) sent invoice INV-1",
    );
  });
});

describe("formatValue", () => {
  it("shows hidden, empty and yes/no in words", () => {
    expect(formatValue("[REDACTED]")).toBe("hidden");
    expect(formatValue("[ERASED]")).toBe("erased");
    expect(formatValue(null)).toBe("empty");
    expect(formatValue("")).toBe("empty");
    expect(formatValue(true)).toBe("yes");
    expect(formatValue(false)).toBe("no");
    expect(formatValue(42)).toBe("42");
    expect(formatValue({ a: 1 })).toBe('{"a":1}');
    expect(formatValue("x".repeat(100))).toHaveLength(80);
  });
});

describe("actorName", () => {
  it("names an erased person without their name", () => {
    const actor = { type: "user" as const, id: "user_1" };
    expect(actorName({ actor })).toBe("User user_1");
    expect(actorName({ actor, erased: ["actor"] })).toBe("An erased person");
    expect(actorName({ actor: { ...actor, name: "Ada" }, erased: ["target"] })).toBe("Ada");
  });
});

describe("humanize and relativeTime", () => {
  it("turns keys into words", () => {
    expect(humanize("billing_email")).toBe("billing email");
    expect(humanize("dueDate")).toBe("due date");
  });

  it("says how long ago", () => {
    const now = new Date("2026-12-11T12:00:00Z");
    expect(relativeTime(new Date("2026-12-11T11:59:30Z"), now, "en")).toBe("just now");
    expect(relativeTime(new Date("2026-12-11T11:55:00Z"), now, "en")).toBe("5 minutes ago");
    expect(relativeTime(new Date("2026-12-11T09:00:00Z"), now, "en")).toBe("3 hours ago");
    expect(relativeTime(new Date("2026-12-10T12:00:00Z"), now, "en")).toBe("yesterday");
  });
});
