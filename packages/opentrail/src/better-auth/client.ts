import type { BetterAuthClientPlugin, BetterFetchOption } from "better-auth/client";
import type { FeedEndpoints, FeedQuery } from "./feed";

/** The server plugin as the auth client infers it: the feed's endpoints. */
interface AuditServerPlugin {
  id: "opentrail-audit";
  // The export is below: the endpoint answers with a file, which the auth client reads as text.
  endpoints: Omit<FeedEndpoints, "exportAuditLog">;
}

/** The auth client reads CSV as text, and NDJSON as a `Blob`. */
async function asText(value: unknown): Promise<unknown> {
  return value instanceof Blob ? value.text() : value;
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
    },
    getActions: ($fetch) => ({
      audit: {
        /** One event, by its id, when it is in scope. */
        event: (id: string, fetchOptions?: { headers?: HeadersInit }) =>
          $fetch<Awaited<ReturnType<FeedEndpoints["getAuditEvent"]>>>(`/audit/events/${encodeURIComponent(id)}`, {
            method: "GET",
            ...fetchOptions,
          }),
        /** The events that match, as the text of a file: CSV, or NDJSON with `format: "ndjson"`. */
        export: async (options?: {
          query?: FeedQuery & { format?: "csv" | "ndjson" };
          fetchOptions?: Omit<BetterFetchOption, "method" | "query">;
        }) => {
          const answer = await $fetch<string>("/audit/export", {
            ...options?.fetchOptions,
            method: "GET",
            query: options?.query,
          });
          // With `throw: true`, the auth client gives the data itself instead of { data, error }.
          if (!answer || typeof answer !== "object" || !("data" in answer))
            return (await asText(answer)) as typeof answer;
          return { ...answer, data: await asText(answer.data) } as typeof answer;
        },
      },
    }),
  } satisfies BetterAuthClientPlugin;
}
