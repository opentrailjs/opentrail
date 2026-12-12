"use client";

import { createOpentrailClient } from "opentrail/react";
import type { audit } from "@/lib/audit";
import { ActivityFeed } from "./activity-feed";

// Reads from app/api/audit/[...path]/route.ts. Action names are typed from the server's audit.
const opentrailClient = createOpentrailClient<typeof audit>({ baseURL: "/api/audit" });

/** Every change to one invoice: "Abebe changed amount from 100 to 120". */
export function InvoiceHistory({ invoiceId }: { invoiceId: string }) {
  return <ActivityFeed client={opentrailClient} target={{ type: "invoice", id: invoiceId }} />;
}

/** The whole team: invoices, sign-ins of members and membership changes. */
export function TeamActivity() {
  return <ActivityFeed client={opentrailClient} limit={10} refreshInterval={30_000} />;
}
