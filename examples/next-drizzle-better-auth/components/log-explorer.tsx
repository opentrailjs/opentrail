"use client";

import { type ExplorerFilters, type UseLogExplorerOptions, useLogExplorer } from "opentrail/explorer";
import {
  type AuditEvent,
  actorName,
  ChangeList,
  describeEvent,
  formatValue,
  humanize,
  type OpentrailClient,
  targetName,
} from "opentrail/react";
import { useEffect, useId, useRef, useState } from "react";

const cx = (...classes: (string | false | undefined)[]) => classes.filter(Boolean).join(" ");

export interface LogExplorerProps extends Omit<UseLogExplorerOptions, "client"> {
  client: OpentrailClient;
  /** A field to pick the organization, for admins whose authorize returns { all: true }. */
  showOrganization?: boolean;
  className?: string;
}

type Actions = Record<string, { message?: string }>;

const when = (date: Date) => date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const field = "rounded-md border border-border bg-background px-3 py-2 text-sm";
const outline =
  "inline-flex items-center rounded-md border border-border px-3 py-2 text-sm font-medium disabled:opacity-50";

function Sentence({ event, actions }: { event: AuditEvent; actions: Actions }) {
  return (
    <>
      {describeEvent(event, { actions })
        .map((s) => s.text)
        .join("")}
    </>
  );
}

function Outcome({ event }: { event: AuditEvent }) {
  return event.outcome === "failure" ? (
    <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-xs font-medium text-destructive">Failed</span>
  ) : (
    <span className="text-xs text-muted-foreground">Succeeded</span>
  );
}

function Detail({
  id,
  event,
  actions,
  onFilter,
  onClose,
}: {
  id: string;
  event: AuditEvent;
  actions: Actions;
  onFilter: (patch: Partial<ExplorerFilters>) => void;
  onClose: () => void;
}) {
  const ctx = event.context ?? {};
  const rows: [string, string | undefined][] = [
    ["When", `${when(event.occurredAt)} (${event.occurredAt.toISOString()})`],
    ["Action", event.action],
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
  const metadata = Object.entries(event.metadata ?? {});
  const target = event.target;
  // Each event opened takes focus, so a keyboard or screen reader user lands on what they opened.
  const panel = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: focus moves when another event opens.
  useEffect(() => {
    panel.current?.focus();
  }, [event.id]);
  return (
    <section
      ref={panel}
      id={id}
      tabIndex={-1}
      aria-label="Event details"
      className="space-y-4 rounded-lg border border-border p-4 outline-none"
    >
      <div className="flex items-start justify-between gap-4">
        <h3 className="font-medium">
          <Sentence event={event} actions={actions} />
        </h3>
        <Outcome event={event} />
      </div>
      <dl className="grid grid-cols-[8rem_1fr] gap-x-4 gap-y-1 text-sm">
        {rows
          .filter((r): r is [string, string] => !!r[1])
          .map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="break-all">{value}</dd>
            </div>
          ))}
        {metadata.map(([key, value]) => (
          <div key={`m:${key}`} className="contents">
            <dt className="text-muted-foreground">{humanize(key)}</dt>
            <dd className="break-all">{formatValue(value)}</dd>
          </div>
        ))}
      </dl>
      {event.changes && Object.keys(event.changes).length > 0 && (
        <ChangeList changes={event.changes} className="space-y-0.5 text-sm text-muted-foreground" />
      )}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={outline}
          onClick={() => onFilter({ actor: { id: event.actor.id, type: event.actor.type, name: actorName(event) } })}
        >
          Only this person
        </button>
        {target && (
          <button
            type="button"
            className={outline}
            onClick={() => onFilter({ target: { type: target.type, id: target.id, name: targetName(event) } })}
          >
            Only this record
          </button>
        )}
        {ctx.traceId && (
          <button type="button" className={outline} onClick={() => onFilter({ traceId: ctx.traceId })}>
            Whole trace
          </button>
        )}
        <button type="button" className={outline} onClick={onClose}>
          Close
        </button>
      </div>
    </section>
  );
}

/** A searchable audit log, styled with Tailwind and shadcn/ui colors. */
export function LogExplorer({ client, showOrganization = false, className, ...options }: LogExplorerProps) {
  const explorer = useLogExplorer({ client, ...options });
  const { filters, setFilters, clearFilters, feed, selected } = explorer;
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState(false);
  // The last file was cut: more events matched than one file holds.
  const [cut, setCut] = useState<{ count: number; nextCursor: string } | null>(null);
  const detailId = useId();
  // The button that opened the details: focus goes back to it when they close, if its row is still there.
  const opener = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (selected || !opener.current) return;
    if (opener.current.isConnected) opener.current.focus();
    opener.current = null;
  }, [selected]);
  const narrow = (patch: Partial<ExplorerFilters>) => {
    setFilters(patch);
    explorer.select(null);
  };
  const download = async (cursor?: string) => {
    setDownloading(true);
    setDownloadError(false);
    setCut(null);
    try {
      const file = await explorer.download("csv", cursor);
      if (file.nextCursor) setCut({ count: file.count, nextCursor: file.nextCursor });
    } catch {
      setDownloadError(true);
    } finally {
      setDownloading(false);
    }
  };

  const chips: { key: keyof ExplorerFilters; label: string }[] = [];
  if (filters.actor) chips.push({ key: "actor", label: `Person: ${filters.actor.name ?? filters.actor.id}` });
  if (filters.target) chips.push({ key: "target", label: `Record: ${filters.target.name ?? filters.target.id}` });
  if (filters.traceId) chips.push({ key: "traceId", label: `Trace: ${filters.traceId.slice(0, 8)}` });

  return (
    <div className={cx("space-y-4", className)}>
      <form
        aria-label="Filter events"
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => e.preventDefault()}
      >
        <input
          type="search"
          aria-label="Search"
          placeholder="Search people, records and actions"
          maxLength={100}
          className={cx(field, "min-w-64 flex-1")}
          value={filters.search ?? ""}
          onChange={(e) => setFilters({ search: e.target.value })}
        />
        <select
          aria-label="Action"
          className={field}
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
          className={field}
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
          className={field}
          value={filters.from ?? ""}
          onChange={(e) => setFilters({ from: e.target.value })}
        />
        <input
          type="date"
          aria-label="To"
          className={field}
          value={filters.to ?? ""}
          onChange={(e) => setFilters({ to: e.target.value })}
        />
        {showOrganization && (
          <input
            type="text"
            aria-label="Organization"
            placeholder="Organization id"
            className={field}
            value={filters.organizationId ?? ""}
            onChange={(e) => setFilters({ organizationId: e.target.value })}
          />
        )}
        {explorer.activeFilters > 0 && (
          <button type="button" className={outline} onClick={() => clearFilters()}>
            Clear filters
          </button>
        )}
        <button type="button" className={outline} disabled={downloading} onClick={() => void download()}>
          Download CSV
        </button>
      </form>
      {downloadError && (
        <p role="alert" className="text-sm text-destructive">
          Couldn't download the events.
        </p>
      )}
      {cut && (
        <p role="status" className="text-sm text-muted-foreground">
          The file has the newest {cut.count.toLocaleString()} events that match. Narrow the filters, or{" "}
          <button
            type="button"
            className="underline underline-offset-4"
            disabled={downloading}
            onClick={() => void download(cut.nextCursor)}
          >
            download the next part
          </button>
          .
        </p>
      )}
      {chips.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {chips.map((c) => (
            <span key={c.key} className="inline-flex items-center gap-1 rounded-full bg-muted px-3 py-1 text-xs">
              {c.label}
              <button
                type="button"
                aria-label={`Remove filter: ${c.label}`}
                className="text-muted-foreground hover:text-foreground"
                onClick={() => clearFilters(c.key)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      {feed.status === "loading" || feed.status === "idle" ? (
        <p className="text-sm text-muted-foreground" aria-busy="true">
          Loading events...
        </p>
      ) : feed.status === "error" && feed.error ? (
        <p role="alert" className="text-sm text-destructive">
          {feed.error.status === 403 ? "You don't have access to these events." : "Couldn't load events."}
        </p>
      ) : feed.events.length === 0 ? (
        <p className="text-sm text-muted-foreground">No events match these filters.</p>
      ) : (
        <table className="w-full text-sm">
          <thead className="text-left text-muted-foreground">
            <tr>
              <th scope="col" className="py-2 font-medium">
                When
              </th>
              <th scope="col" className="py-2 font-medium">
                Person
              </th>
              <th scope="col" className="py-2 font-medium">
                What happened
              </th>
              <th scope="col" className="py-2 font-medium">
                Record
              </th>
              <th scope="col" className="py-2 font-medium">
                Result
              </th>
            </tr>
          </thead>
          <tbody>
            {feed.events.map((event) => (
              <tr key={event.id} className={cx("border-t border-border", selected?.id === event.id && "bg-muted")}>
                <td className="py-2 pr-4 whitespace-nowrap text-muted-foreground">
                  <time dateTime={event.occurredAt.toISOString()}>{when(event.occurredAt)}</time>
                </td>
                <td className="py-2 pr-4">{actorName(event)}</td>
                <td className="py-2 pr-4">
                  <button
                    type="button"
                    className="text-left underline-offset-2 hover:underline"
                    aria-expanded={selected?.id === event.id}
                    aria-controls={selected?.id === event.id ? detailId : undefined}
                    onClick={(e) => {
                      opener.current = e.currentTarget;
                      explorer.select(selected?.id === event.id ? null : event);
                    }}
                  >
                    <Sentence event={event} actions={feed.actions} />
                  </button>
                </td>
                <td className="py-2 pr-4">{event.target ? targetName(event) : ""}</td>
                <td className="py-2">
                  <Outcome event={event} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {feed.status === "success" && feed.error && (
        <p role="alert" className="text-sm text-destructive">
          Couldn't load more events.
        </p>
      )}
      {feed.hasMore && feed.status === "success" && (
        <button type="button" className={outline} disabled={feed.loadingMore} onClick={() => void feed.loadMore()}>
          {feed.loadingMore ? "Loading..." : "Load more"}
        </button>
      )}
      {selected && (
        <Detail
          id={detailId}
          event={selected}
          actions={feed.actions}
          onFilter={narrow}
          onClose={() => explorer.select(null)}
        />
      )}
    </div>
  );
}
