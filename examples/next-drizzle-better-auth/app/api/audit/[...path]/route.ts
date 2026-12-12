import { audit } from "@/lib/audit";

// Serves /api/audit/feed and /api/audit/events/:id to the activity feed.
// `authorize` in lib/audit.ts decides who reads what.
export const GET = (request: Request) => audit.handler(request);
