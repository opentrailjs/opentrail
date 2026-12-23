import { type ReactNode, useEffect, useState } from "react";
import type { FeedClient, FeedParams } from "../client";
import type { ActionMap, AuditEvent, Changes } from "../index";
import { describeEvent, formatValue, humanize, relativeTime, type Segment } from "./format";
import { type ActivityGroup, groupByTrace } from "./trace";
import { useActivity } from "./use-activity";

/** Replace the sentence for one action, e.g. to add a link. */
export type MessageRenderer = (event: AuditEvent, parts: { actor: string; target: string }) => ReactNode;

function Segments({ segments }: { segments: Segment[] }) {
  return (
    <>
      {segments.map((s, i) =>
        s.kind === "text" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of a sentence never reorder.
          <span key={i}>{s.text}</span>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of a sentence never reorder.
          <strong key={i} data-opentrail={s.kind}>
            {s.text}
          </strong>
        ),
      )}
    </>
  );
}

/** A clock that ticks once a minute, so "5 minutes ago" stays true. */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/** `false` on the server and while React hydrates, `true` once mounted in the browser. */
function useMounted(): boolean {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted;
}

export interface RelativeTimeProps {
  date: Date;
  /** The time to count from. Default now, updated once a minute. For tests and server rendering. */
  now?: Date;
  className?: string;
}

/** "5 minutes ago", kept true as time passes, with the full date and time on hover. */
export function RelativeTime({ date, now, className }: RelativeTimeProps) {
  const ticking = useNow();
  // The full date is in the reader's time zone and language, which the server doesn't know.
  // It comes once mounted, so the server's HTML and the browser's first render agree.
  const mounted = useMounted();
  return (
    <time
      // React keeps the server's text, which can be hours old on a cached page. A new element has today's.
      key={mounted ? "browser" : "server"}
      data-opentrail="time"
      dateTime={date.toISOString()}
      title={mounted ? date.toLocaleString() : undefined}
      className={className}
      // "5 minutes ago" can turn into "6 minutes ago" between the server and the browser.
      suppressHydrationWarning
    >
      {relativeTime(date, now ?? ticking)}
    </time>
  );
}

export interface ChangeListProps {
  changes: Changes;
  className?: string;
}

/** The fields an event changed, each as "field: before → after". Hidden values read "hidden". */
export function ChangeList({ changes, className }: ChangeListProps) {
  const entries = Object.entries(changes);
  if (entries.length === 0) return null;
  return (
    <ul data-opentrail="changes" className={className}>
      {entries.map(([field, { before, after }]) => (
        <li key={field} data-opentrail="change">
          <span data-opentrail="field">{humanize(field)}</span>
          {": "}
          <span data-opentrail="before">{formatValue(before)}</span>
          {" → "}
          <span data-opentrail="after">{formatValue(after)}</span>
        </li>
      ))}
    </ul>
  );
}

export interface ActivityItemProps {
  event: AuditEvent;
  actions?: ActionMap;
  /** Name the target in the sentence. Default `true`. */
  showTarget?: boolean;
  /** Show the list of changed fields under the sentence. Default `true`. */
  showChanges?: boolean;
  /** Your own wording per action. Wins over `defineActions` and the defaults. */
  messages?: Record<string, MessageRenderer>;
  className?: string;
  /** For tests and server rendering. */
  now?: Date;
}

/** One line of the feed: the sentence, when it happened and what changed. */
export function ActivityItem({
  event,
  actions,
  showTarget = true,
  showChanges = true,
  messages,
  className,
  now,
}: ActivityItemProps) {
  const segments = describeEvent(event, { ...(actions ? { actions } : {}), showTarget });
  const custom = messages?.[event.action];
  const actor = segments.find((s) => s.kind === "actor")?.text ?? "";
  const target = segments.find((s) => s.kind === "target")?.text ?? "";
  // A one-field update already says what changed in its sentence.
  const changes = event.changes && Object.keys(event.changes).length > 1 ? event.changes : undefined;
  const failed = event.outcome === "failure";

  return (
    <li data-opentrail="item" data-action={event.action} data-outcome={event.outcome} className={className}>
      <p data-opentrail="message">{custom ? custom(event, { actor, target }) : <Segments segments={segments} />}</p>
      {failed && <span data-opentrail="failed">Failed</span>}
      <RelativeTime date={event.occurredAt} {...(now ? { now } : {})} />
      {showChanges && changes && <ChangeList changes={changes} />}
    </li>
  );
}

export interface ActivityFeedProps<A extends string = string> extends Omit<FeedParams<A>, "cursor"> {
  client: FeedClient<A>;
  /**
   * Name the target in each sentence. Defaults to `false` when the feed is
   * filtered to one target, since the page already says which record it is.
   */
  showTarget?: boolean;
  showChanges?: boolean;
  messages?: Record<string, MessageRenderer>;
  /** Poll for new events every this many milliseconds. */
  refreshInterval?: number;
  /** Shown when there are no events. */
  empty?: ReactNode;
  /** Shown while the first page loads. */
  loading?: ReactNode;
  /** Shown when the request fails, e.g. when `authorize` refuses it. */
  error?: ReactNode | ((error: Error) => ReactNode);
  /** Text of the button that loads older events. */
  loadMoreLabel?: string;
  /**
   * Show the events of one trace, such as an API call and the jobs it started,
   * as one entry that reads oldest first. Default `true`.
   */
  groupTraces?: boolean;
  /** The line above a grouped trace. Default "3 steps of one action". */
  traceLabel?: (events: AuditEvent[]) => ReactNode;
  className?: string;
  itemClassName?: string;
}

const defaultTraceLabel = (events: AuditEvent[]) => `${events.length} steps of one action`;

/**
 * A ready-made activity feed.
 *
 * ```tsx
 * <ActivityFeed client={opentrailClient} target={{ type: "invoice", id }} />
 * ```
 */
export function ActivityFeed<A extends string = string>({
  client,
  showTarget,
  showChanges,
  messages,
  refreshInterval,
  empty = "No activity yet.",
  loading = "Loading activity...",
  error: errorView,
  loadMoreLabel = "Load more",
  groupTraces = true,
  traceLabel = defaultTraceLabel,
  className,
  itemClassName,
  ...params
}: ActivityFeedProps<A>) {
  const feed = useActivity<A>({ client, ...params, ...(refreshInterval ? { refreshInterval } : {}) });
  const nameTarget = showTarget ?? !params.target;

  if (feed.status === "loading" || feed.status === "idle") {
    return (
      <div data-opentrail="feed" data-state="loading" className={className} aria-busy="true">
        {loading}
      </div>
    );
  }

  const failure = (error: Error & { status?: number }) =>
    typeof errorView === "function"
      ? errorView(error)
      : (errorView ?? (error.status === 403 ? "You don't have access to this activity." : "Couldn't load activity."));

  if (feed.status === "error" && feed.error) {
    const view = failure(feed.error);
    return (
      <div data-opentrail="feed" data-state="error" className={className} role="alert">
        {view}
      </div>
    );
  }

  if (feed.events.length === 0) {
    return (
      <div data-opentrail="feed" data-state="empty" className={className}>
        {empty}
      </div>
    );
  }

  const item = (event: AuditEvent<A>) => (
    <ActivityItem
      key={event.id}
      event={event}
      actions={feed.actions}
      showTarget={nameTarget}
      {...(showChanges !== undefined ? { showChanges } : {})}
      {...(messages ? { messages } : {})}
      {...(itemClassName ? { className: itemClassName } : {})}
    />
  );
  const groups: ActivityGroup<A>[] = groupTraces
    ? groupByTrace(feed.events)
    : feed.events.map((event) => ({ events: [event], latestAt: event.occurredAt }));

  return (
    <div data-opentrail="feed" data-state="ready" className={className}>
      <ol data-opentrail="list">
        {groups.map((group) => {
          const [first] = group.events;
          if (group.events.length === 1 && first) return item(first);
          return (
            <li
              key={`trace:${group.traceId}`}
              data-opentrail="trace"
              data-trace-id={group.traceId}
              {...(itemClassName ? { className: itemClassName } : {})}
            >
              <p data-opentrail="trace-label">{traceLabel(group.events)}</p>
              <ol data-opentrail="trace-steps">{group.events.map(item)}</ol>
            </li>
          );
        })}
      </ol>
      {feed.error && (
        // "Load more" or a refresh failed; what is on screen stays.
        <p data-opentrail="feed-error" role="alert">
          {failure(feed.error)}
        </p>
      )}
      {feed.hasMore && (
        <button
          type="button"
          data-opentrail="load-more"
          onClick={() => void feed.loadMore()}
          disabled={feed.loadingMore}
        >
          {feed.loadingMore ? "Loading..." : loadMoreLabel}
        </button>
      )}
    </div>
  );
}
