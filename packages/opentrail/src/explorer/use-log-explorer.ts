import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DownloadedFile, FeedClient, FeedParams } from "../client";
import type { ActionMap, ActorType, AuditEvent, Outcome } from "../index";
import { humanize } from "../react/format";
import { type UseActivityResult, useActivity } from "../react/use-activity";

/** What the explorer is filtered by. Every field is optional; an empty object shows every event `authorize` allows. */
export interface ExplorerFilters {
  /** Text to look for in the action, the person and the record. */
  search?: string;
  /** One action, e.g. `"invoice.updated"`. */
  action?: string;
  outcome?: Outcome;
  /** One person's events. `name` is only for showing the filter. */
  actor?: { id: string; type?: ActorType; name?: string };
  /** One record's events. `name` is only for showing the filter. */
  target?: { type: string; id: string; name?: string };
  /** Every event of one trace: an API call and the jobs it started. */
  traceId?: string;
  /** What an agent or an admin did for one person. */
  onBehalfOf?: string;
  /** For admins who read every organization. `authorize` still decides what they can read. */
  organizationId?: string;
  /** The first day to show, `"2026-12-01"`, in the viewer's time zone. */
  from?: string;
  /** The last day to show, `"2026-12-31"`, included, in the viewer's time zone. */
  to?: string;
}

/** A filter the explorer can clear on its own. */
export type ExplorerFilterKey = keyof ExplorerFilters;

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The start of a `"YYYY-MM-DD"` day in the viewer's time zone, or `undefined` for anything else. */
export function startOfDay(day: string | undefined, plusDays = 0): Date | undefined {
  const m = day ? DAY.exec(day) : null;
  if (!m) return undefined;
  const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + plusDays);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** The feed query for a set of explorer filters. `to` takes in the whole last day. */
export function explorerParams<A extends string = string>(filters: ExplorerFilters): Omit<FeedParams<A>, "cursor"> {
  const params: Omit<FeedParams<A>, "cursor"> = {};
  const search = filters.search?.trim();
  if (search) params.search = search;
  if (filters.action) params.action = filters.action as A;
  if (filters.outcome) params.outcome = filters.outcome;
  if (filters.actor?.id) {
    params.actor = { id: filters.actor.id, ...(filters.actor.type ? { type: filters.actor.type } : {}) };
  }
  if (filters.target?.type && filters.target.id) params.target = { type: filters.target.type, id: filters.target.id };
  if (filters.traceId) params.traceId = filters.traceId;
  if (filters.onBehalfOf) params.onBehalfOf = filters.onBehalfOf;
  if (filters.organizationId?.trim()) params.organizationId = filters.organizationId.trim();
  const from = startOfDay(filters.from);
  const to = startOfDay(filters.to, 1);
  if (from) params.from = from;
  if (to) params.to = to;
  return params;
}

/** How many filters are set, for a "Clear filters" button. */
export function countFilters(filters: ExplorerFilters): number {
  return (Object.keys(filters) as ExplorerFilterKey[]).filter((k) => {
    const v = filters[k];
    return typeof v === "string" ? v.trim() !== "" : v !== undefined;
  }).length;
}

export interface ActionOption {
  /** The action name, e.g. `"invoice.updated"`. */
  value: string;
  /** How it reads, e.g. `"invoice updated"`. */
  label: string;
}

export interface UseLogExplorerOptions {
  client: FeedClient<string>;
  /** Filters to start with, e.g. from the page's URL. */
  defaultFilters?: ExplorerFilters;
  /** Called whenever the filters change, e.g. to keep them in the URL. */
  onFiltersChange?: (filters: ExplorerFilters) => void;
  /** Events per page, 1 to 100. Default 50. */
  pageSize?: number;
  /** Milliseconds to wait after the last key press before searching. Default 300. */
  searchDelay?: number;
  /** Set to `false` to wait, e.g. until the user is known. Default `true`. */
  enabled?: boolean;
}

export interface UseLogExplorerResult {
  filters: ExplorerFilters;
  /** Changes some filters and keeps the rest. A value of `undefined` or `""` clears that filter. */
  setFilters(patch: Partial<ExplorerFilters>): void;
  /** Clears one filter, or every filter when no key is given. */
  clearFilters(key?: ExplorerFilterKey): void;
  /** How many filters are set. */
  activeFilters: number;
  /** The events and paging, as `useActivity` returns them. */
  feed: UseActivityResult<string>;
  /** Every action the server defines, for an action filter, sorted by label. */
  actionOptions: ActionOption[];
  /** The event open in the detail view. */
  selected: AuditEvent | null;
  select(event: AuditEvent | null): void;
  /**
   * Saves the events that match the filters as a file, newest first, and
   * returns it. One file holds up to 10,000 events: when more match, the result
   * has `nextCursor`, and `download(format, nextCursor)` saves the next part.
   */
  download(format?: "csv" | "ndjson", cursor?: string): Promise<DownloadedFile>;
}

function clean(filters: ExplorerFilters): ExplorerFilters {
  const out: ExplorerFilters = {};
  for (const [key, value] of Object.entries(filters) as [ExplorerFilterKey, unknown][]) {
    if (value === undefined || value === null || value === "") continue;
    (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

function saveFile(blob: Blob, name: string): void {
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Some browsers start the download after the click returns, so the URL must outlive it.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/**
 * The headless log explorer: filters, a search that waits for typing to stop,
 * paged events, the list of actions to filter by, the open event and a download.
 *
 * ```tsx
 * const explorer = useLogExplorer({ client: opentrailClient });
 * <input value={explorer.filters.search ?? ""} onChange={(e) => explorer.setFilters({ search: e.target.value })} />
 * ```
 */
export function useLogExplorer(options: UseLogExplorerOptions): UseLogExplorerResult {
  const { client, defaultFilters, onFiltersChange, pageSize, searchDelay = 300, enabled = true } = options;
  const [filters, setFilterState] = useState<ExplorerFilters>(() => clean(defaultFilters ?? {}));
  const [search, setSearch] = useState(filters.search ?? "");
  const [selected, select] = useState<AuditEvent | null>(null);
  const [defined, setDefined] = useState<ActionMap>({});
  const onChange = useRef(onFiltersChange);
  onChange.current = onFiltersChange;

  // Search once typing stops; every other filter applies at once.
  useEffect(() => {
    const next = filters.search ?? "";
    if (next === search) return;
    const id = setTimeout(() => setSearch(next), searchDelay);
    return () => clearTimeout(id);
  }, [filters.search, search, searchDelay]);

  const params = useMemo(() => explorerParams({ ...filters, search }), [filters, search]);
  const feed = useActivity<string>({
    client,
    ...params,
    ...(pageSize !== undefined ? { limit: pageSize } : {}),
    enabled,
  });

  // The client may be made during render: ask again when its server changes, not when the object does.
  const clientRef = useRef(client);
  clientRef.current = client;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `client.baseURL` stands for the client.
  useEffect(() => {
    if (!enabled) return;
    const ac = new AbortController();
    clientRef.current.actions({ signal: ac.signal }).then(
      (actions) => setDefined(actions),
      // An older server without the endpoint: the actions on loaded pages still fill the list.
      () => {},
    );
    return () => ac.abort();
  }, [client.baseURL, enabled]);

  // The latest filters, so a change and the callback that reports it see the same value.
  const current = useRef(filters);
  const update = useCallback((next: ExplorerFilters) => {
    current.current = next;
    setFilterState(next);
    onChange.current?.(next);
  }, []);

  const setFilters = useCallback(
    (patch: Partial<ExplorerFilters>) => update(clean({ ...current.current, ...patch })),
    [update],
  );

  const clearFilters = useCallback(
    (key?: ExplorerFilterKey) => {
      update(key ? clean({ ...current.current, [key]: undefined }) : {});
      if (!key || key === "search") setSearch("");
    },
    [update],
  );

  const actionOptions = useMemo(() => {
    const names = new Set([...Object.keys(defined), ...Object.keys(feed.actions)]);
    if (filters.action) names.add(filters.action);
    return [...names]
      .map((value) => ({ value, label: humanize(value) }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [defined, feed.actions, filters.action]);

  const download = useCallback(
    async (format: "csv" | "ndjson" = "csv", cursor?: string) => {
      // The page size is for the list, not for the file.
      const { limit: _limit, ...filters } = params;
      const result = await client.download(cursor ? { ...filters, cursor } : filters, { format });
      const part = cursor ? "-next" : "";
      saveFile(result.file, `audit-events-${new Date().toISOString().slice(0, 10)}${part}.${format}`);
      return result;
    },
    [client, params],
  );

  return {
    filters,
    setFilters,
    clearFilters,
    activeFilters: countFilters(filters),
    feed,
    actionOptions,
    selected,
    select,
    download,
  };
}
