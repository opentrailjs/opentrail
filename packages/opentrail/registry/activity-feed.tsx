"use client";

import {
  type AuditEvent,
  ChangeList,
  describeEvent,
  type FeedParams,
  groupByTrace,
  type OpentrailClient,
  relativeTime,
  useActivity,
} from "opentrail/react";

const cx = (...classes: (string | false | undefined)[]) => classes.filter(Boolean).join(" ");

export interface ActivityFeedProps extends Omit<FeedParams, "cursor"> {
  client: OpentrailClient;
  /** Defaults to false when the feed is for one record. */
  showTarget?: boolean;
  refreshInterval?: number;
  className?: string;
}

function Sentence({
  event,
  actions,
  showTarget,
}: {
  event: AuditEvent;
  actions: Record<string, { message?: string }>;
  showTarget: boolean;
}) {
  return (
    <p className="text-sm text-foreground">
      {describeEvent(event, { actions, showTarget }).map((s, i) =>
        s.kind === "text" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of a sentence never reorder.
          <span key={i}>{s.text}</span>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of a sentence never reorder.
          <span key={i} className={cx("font-medium", s.kind === "value" && "rounded bg-muted px-1 font-mono text-xs")}>
            {s.text}
          </span>
        ),
      )}
    </p>
  );
}

function Item({
  event,
  actions,
  showTarget,
}: {
  event: AuditEvent;
  actions: Record<string, { message?: string }>;
  showTarget: boolean;
}) {
  return (
    <li className="relative">
      <span
        aria-hidden="true"
        className={cx(
          "absolute -left-[21px] top-1.5 size-2 rounded-full",
          event.outcome === "failure" ? "bg-destructive" : "bg-primary",
        )}
      />
      <Sentence event={event} actions={actions} showTarget={showTarget} />
      <div className="flex items-center gap-2">
        {event.outcome === "failure" && (
          <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-xs font-medium text-destructive">Failed</span>
        )}
        <time
          dateTime={event.occurredAt.toISOString()}
          title={event.occurredAt.toLocaleString()}
          className="text-xs text-muted-foreground"
        >
          {relativeTime(event.occurredAt)}
        </time>
      </div>
      {event.changes && Object.keys(event.changes).length > 1 && (
        <ChangeList changes={event.changes} className="mt-1 space-y-0.5 text-xs text-muted-foreground" />
      )}
    </li>
  );
}

/**
 * Activity feed for shadcn/ui apps. The events of one trace, such as an API
 * call and the jobs it started, show as one entry. Edit it freely: it is your code now.
 */
export function ActivityFeed({ client, showTarget, refreshInterval, className, ...params }: ActivityFeedProps) {
  const feed = useActivity({ client, ...params, ...(refreshInterval ? { refreshInterval } : {}) });
  const nameTarget = showTarget ?? !params.target;

  if (feed.status === "loading" || feed.status === "idle") {
    return (
      <div className={cx("space-y-3", className)} aria-busy="true">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-10 animate-pulse rounded-md bg-muted" />
        ))}
      </div>
    );
  }

  if (feed.status === "error" && feed.error) {
    return (
      <p role="alert" className={cx("text-sm text-muted-foreground", className)}>
        {feed.error.status === 403 ? "You don't have access to this activity." : "Couldn't load activity."}
      </p>
    );
  }

  if (feed.events.length === 0) {
    return <p className={cx("text-sm text-muted-foreground", className)}>No activity yet.</p>;
  }

  return (
    <div className={className}>
      <ol className="relative space-y-4 border-l border-border pl-4">
        {groupByTrace(feed.events).map(({ traceId, events }) => {
          const [first] = events;
          if (events.length === 1 && first) {
            return <Item key={first.id} event={first} actions={feed.actions} showTarget={nameTarget} />;
          }
          return (
            <li key={`trace:${traceId}`} className="relative">
              <span aria-hidden="true" className="absolute -left-[21px] top-1.5 size-2 rounded-full bg-primary" />
              <p className="text-xs font-medium text-muted-foreground">{events.length} steps of one action</p>
              <ol className="relative mt-2 space-y-3 border-l border-dashed border-border pl-4">
                {events.map((event) => (
                  <Item key={event.id} event={event} actions={feed.actions} showTarget={nameTarget} />
                ))}
              </ol>
            </li>
          );
        })}
      </ol>
      {feed.error && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          Couldn't load more activity.
        </p>
      )}
      {feed.hasMore && (
        <button
          type="button"
          onClick={() => void feed.loadMore()}
          disabled={feed.loadingMore}
          className="mt-4 text-sm font-medium text-primary hover:underline disabled:opacity-50"
        >
          {feed.loadingMore ? "Loading..." : "Load more"}
        </button>
      )}
    </div>
  );
}
