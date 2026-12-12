"use client";

import { type AuditEvent, ChangeList, describeEvent } from "opentrail/react";

const minutesAgo = (m: number) => new Date(Date.UTC(2026, 0, 1, 12, 0) - m * 60_000);

// What the activity feed shows for a few made-up events.
const events: AuditEvent[] = [
  {
    id: "1",
    occurredAt: minutesAgo(2),
    action: "invoice.updated",
    outcome: "success",
    actor: { type: "user", id: "u1", name: "Abebe" },
    target: { type: "invoice", id: "inv_1", name: "INV-001" },
    changes: { amount: { before: 100, after: 120 } },
    schemaVersion: 1,
  },
  {
    id: "2",
    occurredAt: minutesAgo(9),
    action: "invoice.updated",
    outcome: "success",
    actor: { type: "user", id: "u2", name: "Sara" },
    target: { type: "invoice", id: "inv_2", name: "INV-002" },
    changes: { status: { before: "draft", after: "sent" }, dueDate: { before: "2026-01-10", after: "2026-01-15" } },
    schemaVersion: 1,
  },
  {
    id: "3",
    occurredAt: minutesAgo(30),
    action: "organization.member_role_changed",
    outcome: "success",
    actor: { type: "user", id: "u2", name: "Sara" },
    target: { type: "user", id: "u3", name: "Hana" },
    changes: { role: { before: "member", after: "admin" } },
    schemaVersion: 1,
  },
  {
    id: "4",
    occurredAt: minutesAgo(41),
    action: "user.signed_in",
    outcome: "failure",
    actor: { type: "user", id: "u3", name: "Hana" },
    schemaVersion: 1,
  },
];

const ago = ["2 minutes ago", "9 minutes ago", "30 minutes ago", "41 minutes ago"];

export function SampleFeed() {
  return (
    <ol className="relative space-y-4 border-l border-fd-border pl-4 text-left">
      {events.map((event, i) => (
        <li key={event.id} className="relative">
          <span
            className={`absolute -left-[21px] top-1.5 size-2 rounded-full ${
              event.outcome === "failure" ? "bg-red-500" : "bg-fd-primary"
            }`}
          />
          <p className="text-sm">
            {describeEvent(event).map((s, j) =>
              s.kind === "text" ? (
                // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of a sentence never reorder.
                <span key={j}>{s.text}</span>
              ) : (
                <span
                  // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of a sentence never reorder.
                  key={j}
                  className={
                    s.kind === "value" ? "rounded bg-fd-muted px-1 font-mono text-xs font-medium" : "font-medium"
                  }
                >
                  {s.text}
                </span>
              ),
            )}
          </p>
          <span className="text-xs text-fd-muted-foreground">{ago[i]}</span>
          {event.changes && Object.keys(event.changes).length > 1 && (
            <ChangeList changes={event.changes} className="mt-1 space-y-0.5 text-xs text-fd-muted-foreground" />
          )}
        </li>
      ))}
    </ol>
  );
}
