import type { BetterAuthClientPlugin } from "better-auth/client";
import type { FeedEndpoints } from "./feed";

/** The server plugin as the auth client infers it: the feed's endpoints. */
interface AuditServerPlugin {
  id: "opentrail-audit";
  endpoints: FeedEndpoints;
}

/**
 * The auth client's side of `opentrailAudit({ feed })`. It adds
 * `authClient.audit.feed()`, `.actions()`, `.export()` and `.event(id)`:
 *
 * ```ts
 * export const authClient = createAuthClient({ plugins: [opentrailAuditClient()] });
 * const { data } = await authClient.audit.feed({ query: { limit: 20 } });
 * ```
 *
 * The feed components read the same endpoints with
 * `createOpentrailClient({ baseURL: "/api/auth/audit" })`.
 */
export function opentrailAuditClient() {
  return {
    id: "opentrail-audit",
    $InferServerPlugin: {} as AuditServerPlugin,
    pathMethods: {
      "/audit/feed": "GET",
      "/audit/actions": "GET",
      "/audit/export": "GET",
    },
    getActions: ($fetch) => ({
      audit: {
        /** One event, by its id, when it is in scope. */
        event: (id: string, fetchOptions?: { headers?: HeadersInit }) =>
          $fetch<Awaited<ReturnType<FeedEndpoints["getAuditEvent"]>>>(`/audit/events/${encodeURIComponent(id)}`, {
            method: "GET",
            ...fetchOptions,
          }),
      },
    }),
  } satisfies BetterAuthClientPlugin;
}
