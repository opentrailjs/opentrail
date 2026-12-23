import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FeedClient, FeedParams } from "../client";
import { feedSearchParams, OpentrailClientError } from "../client";
import type { ActionMap, AuditEvent } from "../index";

export interface UseActivityOptions<A extends string = string> extends Omit<FeedParams<A>, "cursor"> {
  client: FeedClient<A>;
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
  /** The last failure: of the first page (status `"error"`), or of "Load more" or a refresh, which keep what is on screen. */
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

/** Both lists as one, newest first like the feed. An event that committed late can sort below ones already shown. */
function merge<A extends string>(shown: AuditEvent<A>[], more: AuditEvent<A>[]): AuditEvent<A>[] {
  const seen = new Set(shown.map((e) => e.id));
  return [...shown, ...more.filter((e) => !seen.has(e.id))].sort(
    (a, b) => b.occurredAt.getTime() - a.occurredAt.getTime() || (a.id < b.id ? 1 : -1),
  );
}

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
  // The key is the query string the client sends, so every filter counts, a new one too.
  const key = `${client.baseURL}?${feedSearchParams(params).toString()}`;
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
  // Counts the lists started: on new filters, and when a refresh starts again. A page belongs to the list it was asked for.
  const list = useRef(0);
  // The refresh under way, so polls never overlap.
  const polling = useRef<{ gen: number; done: Promise<void> } | null>(null);

  // First page, again whenever the filters change.
  useEffect(() => {
    if (!enabled) {
      setStatus("idle");
      return;
    }
    const gen = ++generation.current;
    const ac = new AbortController();
    controller.current = ac;
    list.current++;
    setLoadingMore(false);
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
    const current = list.current;
    setLoadingMore(true);
    try {
      const page = await clientRef.current.feed(
        { ...query, cursor },
        controller.current ? { signal: controller.current.signal } : {},
      );
      if (current !== list.current) return;
      setEvents((prev) => merge(prev, page.events));
      setActions((prev) => ({ ...prev, ...page.actions }));
      setCursor(page.nextCursor);
      setError(null);
    } catch (err) {
      if (current === list.current && !isAbort(err)) setError(toError(err));
    } finally {
      if (current === list.current) setLoadingMore(false);
    }
  }, [cursor, loadingMore, query]);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const gen = generation.current;
    if (polling.current?.gen === gen) return polling.current.done;
    const run = async () => {
      try {
        const page = await clientRef.current.feed(
          query,
          controller.current ? { signal: controller.current.signal } : {},
        );
        if (gen !== generation.current) return;
        const prev = eventsRef.current;
        const seen = new Set(prev.map((e) => e.id));
        const fresh = page.events.filter((e) => !seen.has(e.id));
        if (prev.length === 0 || (page.nextCursor && fresh.length === page.events.length)) {
          // Nothing yet, or more new events than one page: start again from this
          // page, so no gap is left between it and the old list.
          list.current++;
          setLoadingMore(false);
          setEvents(page.events);
          setCursor(page.nextCursor);
        } else if (fresh.length > 0) {
          setEvents((shown) => merge(shown, page.events));
        }
        setActions((p) => ({ ...p, ...page.actions }));
        setError(null);
        setStatus("success");
      } catch (err) {
        // A failed poll keeps what is on screen.
        if (gen === generation.current && !isAbort(err)) setError(toError(err));
      }
    };
    const done = run().finally(() => {
      if (polling.current?.done === done) polling.current = null;
    });
    polling.current = { gen, done };
    return done;
  }, [enabled, query]);

  useEffect(() => {
    if (!enabled || !refreshInterval || refreshInterval <= 0) return;
    const id = setInterval(() => void refresh(), refreshInterval);
    return () => clearInterval(id);
  }, [enabled, refreshInterval, refresh]);

  return { status, events, actions, error, hasMore: !!cursor, loadingMore, loadMore, refresh };
}
