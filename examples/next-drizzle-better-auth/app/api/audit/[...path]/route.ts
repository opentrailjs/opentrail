import { toNextJsHandler } from "opentrail/next";
import { audit } from "@/lib/audit";

// Serves /api/audit/feed and /api/audit/events/:id to the activity feed, and
// any plugin endpoints. `authorize` in lib/audit.ts decides who reads what.
export const { GET, POST, PATCH, PUT, DELETE, OPTIONS } = toNextJsHandler(audit);
