import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ActionMap, AuditEvent } from "../index";
import type { FeedParams, OpentrailClient } from "./client";
import { OpentrailClientError } from "./client";

export interface UseActivityOptions<A extends string = string> extends Omit<FeedParams<A>, "cursor"> {
  client: OpentrailClient<A>;
  /** Poll for new events every this many milliseconds. Off by default. */
  refreshInterval?: number;
  /** Set to `false` to wait, e.g. until the user is known. Default `true`. */
  enabled?: boolean;
}

export type ActivityStatus = "idle" | "loading" | "success" | "error";

export interface UseActivityResult<A extends string = string> {
  status: ActivityStatus;
  events: AuditEvent<A>[];
  /** Wording for the actions loaded so far, from `defineActions`. */
  actions: ActionMap;
  error: OpentrailClientError | null;
  hasMore: boolean;
  /** True while the next page loads. */
  loadingMore: boolean;
  /** Loads the next page by cursor, for "Load more" or infinite scroll. */
  loadMore(): Promise<void>;
  /** Fetches the newest events again and adds any that are new to the top. */
  refresh(): Promise<void>;
}

function toError(err: unknown): OpentrailClientError {
  if (err instanceof OpentrailClientError) return err;
  return new OpentrailClientError(err instanceof Error ? err.message : "Something went wrong.", 0, "UNKNOWN");
}

const isAbort = (err: unknown) => err instanceof Error && err.name === "AbortError";

/**
 * The headless feed: events newest first, paged by cursor.
 *
 * ```tsx
 * const { events, loadMore, hasMore } = useActivity({ client, target: { type: "invoice", id } });
 * ```
 */
export function useActivity<A extends string = string>(options: UseActivityOptions<A>): UseActivityResult<A> {
  const { client, refreshInterval, enabled = true, ...params } = options;
  // Re-run when the filters change, not when the caller passes a new object with the same values.
  const key = JSON.stringify([
    client.baseURL,
    params.target,
    params.actor,
    params.action,
    params.organizationId,
    params.traceId,
    params.outcome,
    params.search?.trim(),
    params.from instanceof Date ? params.from.toISOString() : params.from,
    params.to instanceof Date ? params.to.toISOString() : params.to,
    params.limit,
  ]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for `params`.
  const query = useMemo(() => params, [key]);

  const [status, setStatus] = useState<ActivityStatus>(enabled ? "loading" : "idle");
  const [events, setEvents] = useState<AuditEvent<A>[]>([]);
  const [actions, setActions] = useState<ActionMap>({});
  const [error, setError] = useState<OpentrailClientError | null>(null);
  const [cursor, setCursor] = useState<string | undefined>();
  const [loadingMore, setLoadingMore] = useState(false);

  const clientRef = useRef(client);
  clientRef.current = client;
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const controller = useRef<AbortController | null>(null);
  const generation = useRef(0);

  // First page, again whenever the filters change.
  useEffect(() => {
    if (!enabled) {
      setStatus("idle");
      return;
    }
    const gen = ++generation.current;
    const ac = new AbortController();
    controller.current = ac;
    setStatus("loading");
    setEvents([]);
    setError(null);
    setCursor(undefined);
    clientRef.current
      .feed(query, { signal: ac.signal })
      .then((page) => {
        if (gen !== generation.current) return;
        setEvents(page.events);
        setActions(page.actions);
        setCursor(page.nextCursor);
        setStatus("success");
      })
      .catch((err: unknown) => {
        if (gen !== generation.current || isAbort(err)) return;
        setError(toError(err));
        setStatus("error");
      });
    return () => ac.abort();
  }, [query, enabled]);

  const loadMore = useCallback(async () => {
    if (!cursor || loadingMore) return;
    const gen = generation.current;
    setLoadingMore(true);
    try {
      const page = await clientRef.current.feed(
        { ...query, cursor },
        controller.current ? { signal: controller.current.signal } : {},
      );
      if (gen !== generation.current) return;
      setEvents((prev) => {
        const seen = new Set(prev.map((e) => e.id));
        return [...prev, ...page.events.filter((e) => !seen.has(e.id))];
      });
      setActions((prev) => ({ ...prev, ...page.actions }));
      setCursor(page.nextCursor);
    } catch (err) {
      if (gen === generation.current && !isAbort(err)) setError(toError(err));
    } finally {
      if (gen === generation.current) setLoadingMore(false);
    }
  }, [cursor, loadingMore, query]);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const gen = generation.current;
    try {
      const page = await clientRef.current.feed(query, controller.current ? { signal: controller.current.signal } : {});
      if (gen !== generation.current) return;
      if (eventsRef.current.length === 0) {
        setEvents(page.events);
        setCursor(page.nextCursor);
      } else {
        setEvents((prev) => {
          const seen = new Set(prev.map((e) => e.id));
          const fresh = page.events.filter((e) => !seen.has(e.id));
          return fresh.length ? [...fresh, ...prev] : prev;
        });
      }
      setActions((prev) => ({ ...prev, ...page.actions }));
      setError(null);
      setStatus("success");
    } catch (err) {
      // A failed poll keeps what is on screen.
      if (gen === generation.current && !isAbort(err)) setError(toError(err));
    }
  }, [enabled, query]);

  useEffect(() => {
    if (!enabled || !refreshInterval || refreshInterval <= 0) return;
    const id = setInterval(() => void refresh(), refreshInterval);
    return () => clearInterval(id);
  }, [enabled, refreshInterval, refresh]);

  return { status, events, actions, error, hasMore: !!cursor, loadingMore, loadMore, refresh };
}
