import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { FeedClient } from "../client";
import type { ActionMap, AuditEvent } from "../index";
import { ChangeList, type MessageRenderer } from "../react/components";
import { actorName, describeEvent, formatValue, humanize, targetName } from "../react/format";
import { type ExplorerFilters, type UseLogExplorerOptions, useLogExplorer } from "./use-log-explorer";

export interface LogExplorerProps extends Omit<UseLogExplorerOptions, "client"> {
  client: FeedClient<string>;
  /**
   * Show a field to pick the organization, for admins whose `authorize`
   * returns `{ all: true }`. Leave it off for customers: their `authorize` returns
   * `{ organizationId }`, and a request for another organization gets 403.
   */
  showOrganization?: boolean;
  /** Show the download buttons. Default `true`. */
  showDownload?: boolean;
  /** Your own wording per action. */
  messages?: Record<string, MessageRenderer>;
  /** Shown when nothing matches. */
  empty?: ReactNode;
  /** Shown when the request fails, e.g. when `authorize` refuses it. */
  error?: ReactNode | ((error: Error) => ReactNode);
  className?: string;
  /** Dates and times in this locale. Defaults to the browser's. */
  locale?: string;
}

const formatTime = (date: Date, locale?: string) =>
  date.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });

function Sentence({
  event,
  actions,
  messages,
}: {
  event: AuditEvent;
  actions: ActionMap;
  messages?: Record<string, MessageRenderer>;
}) {
  const segments = describeEvent(event, { actions });
  const custom = messages?.[event.action];
  if (custom) {
    const actor = segments.find((s) => s.kind === "actor")?.text ?? "";
    const target = segments.find((s) => s.kind === "target")?.text ?? "";
    return <>{custom(event, { actor, target })}</>;
  }
  return <>{segments.map((s) => s.text).join("")}</>;
}

function Chip({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <span data-opentrail="explorer-chip">
      {label}
      <button
        type="button"
        data-opentrail="explorer-chip-remove"
        aria-label={`Remove filter: ${label}`}
        onClick={onRemove}
      >
        ×
      </button>
    </span>
  );
}

function Detail({
  id,
  event,
  actions,
  messages,
  locale,
  onFilter,
  onClose,
}: {
  /** The id the open row's button names in `aria-controls`. */
  id: string;
  event: AuditEvent;
  actions: ActionMap;
  messages?: Record<string, MessageRenderer>;
  locale?: string;
  onFilter: (patch: Partial<ExplorerFilters>) => void;
  onClose: () => void;
}) {
  const ctx = event.context ?? {};
  const rows: [string, string | undefined][] = [
    ["When", `${formatTime(event.occurredAt, locale)} (${event.occurredAt.toISOString()})`],
    ["Action", event.action],
    ["Result", event.outcome === "failure" ? "Failed" : "Succeeded"],
    ["Person", `${actorName(event)} (${humanize(event.actor.type)} ${event.actor.id})`],
    ["On behalf of", event.actor.onBehalfOf],
    ["Record", event.target ? `${targetName(event)} (${humanize(event.target.type)} ${event.target.id})` : undefined],
    ["Organization", event.organizationId],
    ["IP address", ctx.ip],
    ["Browser", ctx.userAgent],
    ["Request", ctx.requestId],
    ["Trace", ctx.traceId],
    ["Source", ctx.source],
    ["Event id", event.id],
  ];
  const metadata = event.metadata && Object.keys(event.metadata).length > 0 ? event.metadata : undefined;
  // Each event opened takes focus, so a keyboard or screen reader user lands on what they opened.
  const panel = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: focus moves when another event opens.
  useEffect(() => {
    panel.current?.focus();
  }, [event.id]);
  return (
    <section ref={panel} id={id} tabIndex={-1} data-opentrail="explorer-detail" aria-label="Event details">
      <h3 data-opentrail="explorer-detail-title">
        <Sentence event={event} actions={actions} {...(messages ? { messages } : {})} />
      </h3>
      <dl data-opentrail="explorer-detail-list">
        {rows
          .filter((r): r is [string, string] => r[1] !== undefined && r[1] !== "")
          .map(([label, value]) => (
            <div key={label} data-opentrail="explorer-detail-row">
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
      </dl>
      {event.changes && Object.keys(event.changes).length > 0 && <ChangeList changes={event.changes} />}
      {metadata && (
        <dl data-opentrail="explorer-metadata">
          {Object.entries(metadata).map(([key, value]) => (
            <div key={key} data-opentrail="explorer-detail-row">
              <dt>{humanize(key)}</dt>
              <dd>{formatValue(value)}</dd>
            </div>
          ))}
        </dl>
      )}
      <div data-opentrail="explorer-detail-actions">
        <button
          type="button"
          onClick={() => onFilter({ actor: { id: event.actor.id, type: event.actor.type, name: actorName(event) } })}
        >
          Only this person
        </button>
        {event.target && (
          <button
            type="button"
            onClick={() =>
              event.target &&
              onFilter({ target: { type: event.target.type, id: event.target.id, name: targetName(event) } })
            }
          >
            Only this record
          </button>
        )}
        {event.actor.onBehalfOf && (
          <button type="button" onClick={() => onFilter({ onBehalfOf: event.actor.onBehalfOf })}>
            Done for this person
          </button>
        )}
        {ctx.traceId && (
          <button type="button" onClick={() => onFilter({ traceId: ctx.traceId })}>
            Whole trace
          </button>
        )}
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
    </section>
  );
}

/**
 * A searchable audit log for admins and customers: search, filters by action,
 * result and dates, a table of events, the full detail of one event and a
 * download of what matches. Unstyled: every part has a `data-opentrail` name.
 *
 * ```tsx
 * <LogExplorer client={opentrailClient} />
 * ```
 */
export function LogExplorer({
  client,
  showOrganization = false,
  showDownload = true,
  messages,
  empty = "No events match these filters.",
  error: errorView,
  className,
  locale,
  ...options
}: LogExplorerProps) {
  const explorer = useLogExplorer({ client, ...options });
  const { filters, setFilters, clearFilters, feed, selected } = explorer;
  const [downloading, setDownloading] = useState(false);
  const [downloadFailed, setDownloadFailed] = useState(false);
  // The last file was cut: more events matched than one file holds.
  const [cut, setCut] = useState<{ format: "csv" | "ndjson"; count: number; nextCursor: string } | null>(null);
  const detailId = useId();
  // The button that opened the details: focus goes back to it when they close, if its row is still there.
  const opener = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (selected || !opener.current) return;
    if (opener.current.isConnected) opener.current.focus();
    opener.current = null;
  }, [selected]);

  const download = async (format: "csv" | "ndjson", cursor?: string) => {
    setDownloading(true);
    setDownloadFailed(false);
    setCut(null);
    try {
      const file = await explorer.download(format, cursor);
      if (file.nextCursor) setCut({ format, count: file.count, nextCursor: file.nextCursor });
    } catch {
      setDownloadFailed(true);
    } finally {
      setDownloading(false);
    }
  };

  const filterAndClose = (patch: Partial<ExplorerFilters>) => {
    setFilters(patch);
    explorer.select(null);
  };

  let body: ReactNode;
  if (feed.status === "loading" || feed.status === "idle") {
    body = (
      <p data-opentrail="explorer-state" data-state="loading" aria-busy="true">
        Loading events...
      </p>
    );
  } else if (feed.status === "error" && feed.error) {
    body = (
      <p data-opentrail="explorer-state" data-state="error" role="alert">
        {typeof errorView === "function"
          ? errorView(feed.error)
          : (errorView ??
            (feed.error.status === 403
              ? "You don't have access to these events."
              : feed.error.status === 400
                ? feed.error.message
                : "Couldn't load events."))}
      </p>
    );
  } else if (feed.events.length === 0) {
    body = (
      <p data-opentrail="explorer-state" data-state="empty">
        {empty}
      </p>
    );
  } else {
    body = (
      <table data-opentrail="explorer-table">
        <thead>
          <tr>
            <th scope="col">When</th>
            <th scope="col">Person</th>
            <th scope="col">What happened</th>
            <th scope="col">Record</th>
            <th scope="col">Result</th>
          </tr>
        </thead>
        <tbody>
          {feed.events.map((event) => (
            <tr
              key={event.id}
              data-opentrail="explorer-row"
              data-outcome={event.outcome}
              data-selected={selected?.id === event.id ? "" : undefined}
            >
              <td>
                <time dateTime={event.occurredAt.toISOString()}>{formatTime(event.occurredAt, locale)}</time>
              </td>
              <td>{actorName(event)}</td>
              <td>
                <button
                  type="button"
                  data-opentrail="explorer-open"
                  aria-expanded={selected?.id === event.id}
                  aria-controls={selected?.id === event.id ? detailId : undefined}
                  onClick={(e) => {
                    opener.current = e.currentTarget;
                    explorer.select(selected?.id === event.id ? null : event);
                  }}
                >
                  <Sentence event={event} actions={feed.actions} {...(messages ? { messages } : {})} />
                </button>
              </td>
              <td>{event.target ? targetName(event) : ""}</td>
              <td>{event.outcome === "failure" ? "Failed" : "Succeeded"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  const chips: { key: keyof ExplorerFilters; label: string }[] = [];
  if (filters.actor) chips.push({ key: "actor", label: `Person: ${filters.actor.name ?? filters.actor.id}` });
  if (filters.target) chips.push({ key: "target", label: `Record: ${filters.target.name ?? filters.target.id}` });
  if (filters.traceId) chips.push({ key: "traceId", label: `Trace: ${filters.traceId.slice(0, 8)}` });
  if (filters.onBehalfOf) chips.push({ key: "onBehalfOf", label: `For: ${filters.onBehalfOf}` });

  return (
    <div data-opentrail="explorer" className={className}>
      <form data-opentrail="explorer-filters" aria-label="Filter events" onSubmit={(e) => e.preventDefault()}>
        <input
          type="search"
          aria-label="Search"
          placeholder="Search people, records and actions"
          maxLength={100}
          value={filters.search ?? ""}
          onChange={(e) => setFilters({ search: e.target.value })}
        />
        <select
          aria-label="Action"
          value={filters.action ?? ""}
          onChange={(e) => setFilters({ action: e.target.value })}
        >
          <option value="">All actions</option>
          {explorer.actionOptions.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <select
          aria-label="Result"
          value={filters.outcome ?? ""}
          onChange={(e) => setFilters({ outcome: (e.target.value || undefined) as ExplorerFilters["outcome"] })}
        >
          <option value="">Any result</option>
          <option value="success">Succeeded</option>
          <option value="failure">Failed</option>
        </select>
        <input
          type="date"
          aria-label="From"
          value={filters.from ?? ""}
          onChange={(e) => setFilters({ from: e.target.value })}
        />
        <input
          type="date"
          aria-label="To"
          value={filters.to ?? ""}
          onChange={(e) => setFilters({ to: e.target.value })}
        />
        {showOrganization && (
          <input
            type="text"
            aria-label="Organization"
            placeholder="Organization id"
            value={filters.organizationId ?? ""}
            onChange={(e) => setFilters({ organizationId: e.target.value })}
          />
        )}
        {explorer.activeFilters > 0 && (
          <button type="button" data-opentrail="explorer-clear" onClick={() => clearFilters()}>
            Clear filters
          </button>
        )}
        {showDownload && (
          <>
            <button
              type="button"
              data-opentrail="explorer-download"
              disabled={downloading}
              onClick={() => void download("csv")}
            >
              Download CSV
            </button>
            <button
              type="button"
              data-opentrail="explorer-download"
              disabled={downloading}
              onClick={() => void download("ndjson")}
            >
              Download JSON
            </button>
          </>
        )}
      </form>
      {downloadFailed && (
        <p data-opentrail="explorer-state" data-state="error" role="alert">
          Couldn't download the events.
        </p>
      )}
      {cut && (
        <p data-opentrail="explorer-state" data-state="cut" role="status">
          The file has the newest {cut.count.toLocaleString(locale)} events that match. Narrow the filters, or{" "}
          <button
            type="button"
            data-opentrail="explorer-download-next"
            disabled={downloading}
            onClick={() => void download(cut.format, cut.nextCursor)}
          >
            download the next part
          </button>
          .
        </p>
      )}
      {chips.length > 0 && (
        <div data-opentrail="explorer-chips">
          {chips.map((c) => (
            <Chip key={c.key} label={c.label} onRemove={() => clearFilters(c.key)} />
          ))}
        </div>
      )}
      {body}
      {feed.status === "success" && feed.error && (
        // "Load more" or a refresh failed; the events on screen stay.
        <p data-opentrail="explorer-state" data-state="error" role="alert">
          Couldn't load more events.
        </p>
      )}
      {feed.hasMore && feed.status === "success" && (
        <button
          type="button"
          data-opentrail="load-more"
          disabled={feed.loadingMore}
          onClick={() => void feed.loadMore()}
        >
          {feed.loadingMore ? "Loading..." : "Load more"}
        </button>
      )}
      {selected && (
        <Detail
          id={detailId}
          event={selected}
          actions={feed.actions}
          {...(messages ? { messages } : {})}
          {...(locale ? { locale } : {})}
          onFilter={filterAndClose}
          onClose={() => explorer.select(null)}
        />
      )}
    </div>
  );
}
