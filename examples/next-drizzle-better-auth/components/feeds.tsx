"use client";

import { createOpentrailClient } from "opentrail/react";
import type { audit } from "@/lib/audit";
import { ActivityFeed } from "./activity-feed";
import { LogExplorer } from "./log-explorer";

// Reads the feed Better Auth serves (opentrailAudit's feed option in lib/auth.ts).
// Action names are typed from the server's audit.
const opentrailClient = createOpentrailClient<typeof audit>({ baseURL: "/api/auth/audit" });

/** Every change to one invoice: "Abebe changed amount from 100 to 120". */
export function InvoiceHistory({ invoiceId }: { invoiceId: string }) {
  return <ActivityFeed client={opentrailClient} target={{ type: "invoice", id: invoiceId }} />;
}

/** The whole team: invoices, sign-ins of members and membership changes. */
export function TeamActivity() {
  return <ActivityFeed client={opentrailClient} limit={10} refreshInterval={30_000} />;
}

/** The team's whole log: search, filters, the detail of one event and a CSV download. */
export function AuditLog() {
  return <LogExplorer client={opentrailClient} pageSize={25} />;
}
