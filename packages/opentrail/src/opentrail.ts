import { type ActionMap, isValidActionName } from "./actions";
import { API_ROUTES, type OpentrailApi, type PluginApi } from "./api";
import type {
  AcceptLateReport,
  AcceptLateRequest,
  CheckpointReport,
  CheckpointRunOptions,
  VerifyOptions,
  VerifyReport,
} from "./checkpoint";
import { BASE_ERROR_CODES } from "./error-codes";

type CheckpointPrune = Pick<ReturnType<typeof import("./checkpoint").createCheckpoints>, "prune">;

import {
  type CheckpointConfig,
  type CheckpointOptions,
  LATE_ACTION,
  resolveCheckpointOptions,
} from "./checkpoint-config";
import { asId, createContextStore, toActor } from "./context";
import { decodeCursor, encodeCursor } from "./cursor";
import {
  createDelivery,
  type DeadLetterPage,
  type DeadLettersOptions,
  type DeliverOptions,
  type DeliveryOptions,
  type DeliveryReport,
  type DeliveryWorker,
  type RedeliverReport,
  type RedeliverRequest,
  type StartDeliveryOptions,
} from "./delivery";
import type { DeliveryHealth, DeliveryHealthOptions } from "./delivery-health";
import { parseDuration } from "./duration";
import { failureReason, OpentrailError } from "./errors";
import { withExactQuery } from "./exact";
import type { ExportFormat } from "./export";
import { unlessBuilding } from "./given";
import type { ApiCall, Authorize, Handler } from "./handler";
import { hideFields } from "./hide";
import { generateId, idTimestamp, isEventId } from "./id";
import { checkTrustedOrigins, type TrustedOrigins } from "./origins-config";
import type { EraseOptions, EraseResult, RewrapResult } from "./personal-data";
import {
  ERASE_ACTION,
  type PersonalDataConfig,
  type PersonalDataOptions,
  resolvePersonalDataOptions,
} from "./personal-data-config";
import type {
  Duration,
  InferPluginErrorCodes,
  InferPluginTypes,
  Logger,
  OpentrailContext,
  OpentrailPlugin,
} from "./plugin";
import {
  CONTEXT_HEADER,
  type ContextBinding,
  checkBinding,
  createContextSigner,
  DEFAULT_CONTEXT_MAX_AGE,
  generateTraceId,
  type HeaderSource,
  readContextHeader,
} from "./propagation";
import {
  checkPluginRateLimits,
  checkRateLimitAdapter,
  checkRateLimitOptions,
  type RateLimitOptions,
} from "./rate-limit-config";
import { createRedactor, type RedactOptions } from "./redact";
import { requestContext, truncateIp } from "./request";
import type { Holds, PruneOptions, PruneReport } from "./retention";
import { isRetentionAction, type RetentionOptions, resolveRetentionOptions } from "./retention-config";
import { checkEndpoints } from "./routes";
import {
  checkFieldValues,
  DEFAULT_DEAD_LETTER_TABLE,
  DEFAULT_DELIVERY_TABLE,
  eventColumns,
  opentrailSchema,
} from "./schema";
import { MAX_SEARCH_LENGTH } from "./search";
import { missingSecret, refuseReplacedSecrets, resolveSecret } from "./secret";
import { fromStoredEvent, toStoredEvent } from "./stored";
import { storableValue } from "./text";
import type {
  Actor,
  ActorInput,
  ActorType,
  AdapterQueryResult,
  AuditEvent,
  Changes,
  ContextHeaderStatus,
  EventContext,
  FieldValue,
  Id,
  NormalizedQuery,
  OpentrailAdapter,
  Outcome,
  RequestContext,
  RequestContextInput,
  StoredEvent,
  TargetInput,
} from "./types";
import { plainCopy } from "./values";

export interface OpentrailOptions {
  /** Where events are stored, e.g. `drizzleAdapter(db)` or `memoryAdapter()`. */
  database: OpentrailAdapter;
  /** Declared actions, from `defineActions`. */
  actions?: ActionMap;
  /** Reject actions that are not declared. Default `false`. */
  strictActions?: boolean;
  /** Keys to redact, added to the default list. Redaction always runs. */
  redact?: RedactOptions;
  /** How to keep IP addresses: as given, with the last part dropped, or not at all. Default `"full"`. */
  ip?: "full" | "truncate" | "off";
  /**
   * What a failed write does outside a transaction. Default `"warn"`. An event
   * that is not valid (a bug in the calling code) always throws.
   */
  onError?: "warn" | "throw";
  plugins?: readonly OpentrailPlugin[];
  /** Where warnings go. Default `console`. */
  logger?: Logger;
  /**
   * Decides who may read events through `audit.handler`. Without it, every
   * request to the handler gets 403.
   */
  authorize?: Authorize;
  /** Where `audit.handler` is mounted. Default `"/api/audit"`. */
  basePath?: string;
  /**
   * Origins other than the handler's own whose pages may send `POST`
   * requests with cookies to `audit.handler` and read its answers, as in
   * Better Auth: `"https://admin.example.com"`, `"*.example.com"` (any
   * subdomain, any protocol) or `"https://*.example.com"`. Or a function of
   * the request that returns them.
   */
  trustedOrigins?: TrustedOrigins;
  /**
   * Turns off the CSRF check: a `POST` with cookies from an origin that
   * isn't trusted is let through. Only for a handler no browser can reach.
   */
  disableCSRFCheck?: boolean;
  /**
   * Limits how often one client may call each route of `audit.handler`, as
   * Better Auth does: on in production, 100 requests in 10 seconds, and 10
   * exports a minute. Counted per IP and route, in memory unless you pass
   * `customStorage`. Answers 429 with `Retry-After`.
   */
  rateLimit?: RateLimitOptions;
  /**
   * The app's secret, at least 32 characters. Default: `OPENTRAIL_SECRET`
   * from the environment. Every feature that needs a key derives its own
   * from it with HKDF: context headers, checkpoint signatures, personal data
   * keys and hashed values. Every service that shares context headers or
   * reads the same personal data needs the same one. Pass a list to rotate:
   * the first one makes new keys, signatures and headers, and all of them
   * read old ones. Make one with `npx opentrail secret`.
   */
  secret?: string | readonly (string | undefined)[];
  /** How long a context header stays valid, e.g. `"7d"`. Default `"1d"`. */
  contextMaxAge?: Duration;
  /**
   * The name this service takes context headers for, such as
   * `"billing-worker"`. `withHeaders()` then accepts only headers made with
   * `contextHeaders({ audience: "billing-worker" })`; without it, only headers
   * made with no audience. So a header taken from one service's messages
   * doesn't work on another's.
   */
  contextAudience?: string;
  /** How `audit.deliver()` sends events to sink plugins. */
  delivery?: DeliveryOptions;
  /**
   * Turns on checkpoints: `audit.checkpoint()` signs a hash of the new events,
   * and `audit.verify()` proves nobody changed, deleted or added an event since.
   */
  checkpoints?: CheckpointOptions;
  /**
   * Turns on retention and legal holds: `audit.prune()` removes events older
   * than `keep`, except those on legal hold.
   *
   * ```ts
   * opentrail({ database, retention: { keep: "400d" } });
   * ```
   */
  retention?: RetentionOptions;
  /**
   * Turns on per-person encryption: the personal parts of an event (names, IP
   * address, user agent, changes, metadata) are encrypted with a key for the
   * person they belong to, and `audit.erase(id)` deletes that key, so the
   * person is forgotten while `verify()` still passes.
   *
   * ```ts
   * opentrail({ database, personalData: {} }); // with OPENTRAIL_SECRET set
   * ```
   */
  personalData?: PersonalDataOptions;
}

/** What `audit.export()` writes: the same filters as `query()`, and a format. */
export interface ExportOptions<A extends string = string> extends Omit<QueryInput<A>, "limit"> {
  /** `"csv"` for a spreadsheet, or `"ndjson"`: one event as JSON per line, with nothing left out. */
  format: ExportFormat;
  /** Most events to write. Default: all that match. */
  max?: number;
}

/** Why `withHeaders` refused a header, for its warning. */
const REFUSED: Record<Exclude<ContextHeaderStatus, "verified">, string> = {
  invalid: "that is invalid",
  expired: "that has expired",
  wrong_audience: "made for another audience",
  wrong_message: "bound to another message",
};

export interface WithHeadersOptions {
  /** `context.source` for events inside, e.g. `"queue:invoice-jobs"`. */
  source?: string;
  /**
   * The message the header must be bound to: the `bind` the sender passed to
   * `contextHeaders()`, such as a job id. A header bound to another message,
   * or to none when this is set, is refused.
   */
  bind?: string;
}

/** Who a header from `contextHeaders()` is for. */
export type ContextHeaderOptions = ContextBinding;

type ActionsOf<O> = O extends { actions: infer A extends ActionMap } ? A : Record<never, never>;
type StrictOf<O> = O extends { strictActions: true } ? true : false;

/** Declared action names, plus any `resource.verb` string unless `strictActions` is on. */
export type ActionName<O> = (keyof ActionsOf<O> & string) | (StrictOf<O> extends true ? never : string & {});

type TargetFor<O, A extends string> = A extends keyof ActionsOf<O>
  ? ActionsOf<O>[A] extends { target: infer T extends string }
    ? { target: TargetInput<T> }
    : { target?: TargetInput }
  : { target?: TargetInput };

/** What `audit.log()` takes. Fields left out come from the current context. */
export type LogInput<O, A extends string> = {
  action: A;
  outcome?: Outcome;
  /** Defaults to the context actor, then to `{ type: "system", id: "system" }`. */
  actor?: ActorInput;
  changes?: Changes;
  context?: EventContext;
  organizationId?: Id;
  metadata?: Record<string, unknown>;
  /** Values for the extra columns that plugins add with `schema`. */
  fields?: Record<string, FieldValue>;
  /**
   * Logs this event once, however often the code runs, e.g. a queue job that
   * is delivered twice. A second `log()` with the same key stores nothing and
   * returns the event already stored. Keys are unique across the whole table,
   * so build one from what names the work: `\`${message.id}:invoice.charged\``.
   * A key already used for another event (another organization, action, actor,
   * target or outcome) throws.
   */
  idempotencyKey?: string;
} & TargetFor<O, A>;

type AnyLogInput<O> =
  | { [K in keyof ActionsOf<O> & string]: LogInput<O, K> }[keyof ActionsOf<O> & string]
  | (StrictOf<O> extends true ? never : LogInput<O, string & {}>);

/**
 * What `withContext` gives back: the callback's result, or for a lazy query it
 * returned (anything awaitable that isn't already a promise), a promise of the
 * query's result.
 */
export type ContextResult<T> = T extends Promise<unknown> ? T : T extends PromiseLike<infer U> ? Promise<U> : T;

export interface QueryInput<A extends string = string> {
  target?: { type: string; id: Id };
  /**
   * What one actor did. With `includeOnBehalfOf`, also what others did for
   * them, with this id as `actor.onBehalfOf`: an agent, or an admin
   * impersonating them. `type` applies to what they did themselves.
   */
  actor?: { id: Id; type?: ActorType; includeOnBehalfOf?: boolean };
  /** What actors did for this person: events with it as `actor.onBehalfOf`. */
  onBehalfOf?: Id;
  action?: A | A[];
  /** One tenant's events. Leave it out to read every tenant's: `undefined` throws, so a missing id never does. */
  organizationId?: Id;
  /** Every event of one piece of work: an API call and the queue jobs it started. */
  traceId?: string;
  /** Only successes, or only failures. */
  outcome?: Outcome;
  /**
   * Text to look for in the action, the actor's id and name, and the
   * target's type, id and name, ignoring case. Up to 100 characters; blank
   * means no search.
   */
  search?: string;
  /** Inclusive. */
  from?: Date;
  /** Exclusive. */
  to?: Date;
  /** 1 to 100. Default 50. */
  limit?: number;
  cursor?: string;
}

export interface QueryResult<A extends string = string> {
  /** Newest first. */
  events: AuditEvent<A>[];
  /** Pass back as `cursor` for the next page. */
  nextCursor?: string;
}

export interface WriteOptions {
  /** The caller's transaction. The event commits or rolls back with the change, and a failed write throws. */
  tx?: unknown;
}

export interface Opentrail<O extends OpentrailOptions = OpentrailOptions> {
  /**
   * Records one event. Returns the stored event, or `null` if a plugin dropped
   * it or the write failed with `onError: "warn"`. With an `idempotencyKey`
   * that is already stored, nothing is written and the stored event comes back.
   */
  log<A extends ActionName<O>>(event: LogInput<O, A>, opts?: WriteOptions): Promise<AuditEvent<A> | null>;
  /** Records several events in one insert. */
  logMany(events: AnyLogInput<O>[], opts?: WriteOptions): Promise<AuditEvent<ActionName<O>>[]>;
  /** Returns events newest first with a `nextCursor`. */
  query(q?: QueryInput<ActionName<O>>): Promise<QueryResult<ActionName<O>>>;
  /** Returns one event, or `null`. */
  get(id: string): Promise<AuditEvent<ActionName<O>> | null>;
  /**
   * Runs `fn` with actor, IP and request id set for every event inside it. A
   * query `fn` returns without awaiting, such as a Drizzle or Prisma query,
   * runs only when awaited, so it is awaited inside the context and you get
   * back a promise of its result.
   */
  withContext<T>(ctx: RequestContextInput, fn: () => T): ContextResult<T>;
  /** Reads the current context. */
  context(): RequestContext | undefined;
  /**
   * Returns the `opentrail-context` header for a queue message or a call to
   * another service: the current actor, organization, request id, trace id
   * and IP, encrypted with a key from the secret. `audience` names the service it
   * is for (its `contextAudience`), and `bind` the message, such as a job id.
   *
   * ```ts
   * const headers = await audit.contextHeaders({ audience: "billing-worker", bind: jobId });
   * await producer.send({ topic: "jobs", messages: [{ key: jobId, value, headers }] });
   * ```
   */
  contextHeaders(opts?: ContextHeaderOptions): Promise<Record<typeof CONTEXT_HEADER, string>>;
  /**
   * Checks the context header in `headers` and runs `fn` with that context,
   * so events in a worker get the person who started the work. The header's
   * context replaces the current one. A header that is missing a valid
   * signature or too old is not trusted: events record the system actor and
   * `context.contextHeader` says why. With no header, the current context stays.
   */
  withHeaders<T>(headers: HeaderSource | null | undefined, fn: () => T, opts?: WithHeadersOptions): Promise<Awaited<T>>;
  /**
   * A standard `Request` to `Response` handler for the feed endpoints:
   * `GET {basePath}/feed` and `GET {basePath}/events/:id`, plus plugin endpoints.
   * Every request passes `authorize` first; without it, every request gets 403.
   */
  handler(request: Request): Promise<Response>;
  /**
   * Sends the next events to every sink plugin and moves each sink's mark.
   * Reads events from the table, so only committed events go out, and a sink
   * that was down catches up. Delivery is at least once: receivers should
   * drop event ids they have already seen. A failing sink is reported, not
   * thrown, and tried again later.
   *
   * ```ts
   * // A cron route on serverless
   * export async function GET() {
   *   await audit.deliver();
   *   return new Response("ok");
   * }
   * ```
   */
  deliver(opts?: DeliverOptions): Promise<DeliveryReport>;
  /**
   * Runs `deliver()` again and again in a long-running worker: at once while
   * a sink is behind, otherwise after waiting `every`. Call `stop()` to end it.
   *
   * ```ts
   * const worker = audit.startDelivery({ every: "5s" });
   * process.on("SIGTERM", () => worker.stop());
   * ```
   */
  startDelivery(opts?: StartDeliveryOptions): DeliveryWorker;
  /**
   * Where each sink stands: how many events wait, how old the oldest one is
   * (the lag), and how many tries in a row failed. Reads the delivery and
   * event tables and changes nothing, so any process can call it, for
   * example a health route, a metrics exporter or `opentrail health`.
   *
   * ```ts
   * const health = await audit.deliveryHealth({ behindAfter: "5m" });
   * if (!health.ok) console.warn(health.sinks.filter((s) => s.status !== "ok"));
   * ```
   */
  deliveryHealth(opts?: DeliveryHealthOptions): Promise<DeliveryHealth>;
  /**
   * The events sinks passed over because their receiver refused them for good,
   * with `onRejected: "skip"`: by sink, then oldest event first. Each one
   * says why it was refused, and when `redeliver()` last sent it.
   *
   * ```ts
   * const { letters, nextCursor } = await audit.deadLetters({ sink: "siem" });
   * ```
   */
  deadLetters(opts?: DeadLettersOptions): Promise<DeadLetterPage>;
  /**
   * Sends stored events to one sink again, for example dead letters once the
   * receiver is fixed. The sink's mark doesn't move. A failed batch comes back
   * as `error` in the report, with the batches before it sent.
   *
   * ```ts
   * const { letters } = await audit.deadLetters({ sink: "siem" });
   * await audit.redeliver({ sink: "siem", events: letters.map((l) => l.eventId) });
   * ```
   */
  redeliver(req: RedeliverRequest): Promise<RedeliverReport>;
  /**
   * Hashes the events written since the last checkpoint together with that
   * checkpoint's hash, signs the result with `checkpoints.privateKey`, or
   * the secret without one, and stores it. Run it from a cron job,
   * every hour for example. Writes don't slow down: `log()` never hashes
   * anything.
   *
   * ```ts
   * export async function GET() {
   *   await audit.checkpoint();
   *   return new Response("ok");
   * }
   * ```
   */
  checkpoint(opts?: CheckpointRunOptions): Promise<CheckpointReport>;
  /**
   * Checks every checkpoint and every event it covers, and names the first
   * event that was changed, deleted or added since. Pass `expect`, a hash you
   * kept outside the database, to also find checkpoints deleted from the end.
   * Also run by `opentrail verify`.
   */
  verify(opts?: VerifyOptions): Promise<VerifyReport>;
  /**
   * Covers events that `verify()` reports as `late` or `added`, once you
   * have checked they are genuine: signs a revision of their checkpoint's
   * range with them in, and your reason. `verify()` then passes and guards
   * them like any other event, and `prune()` goes on. Also run by
   * `opentrail accept-late`.
   *
   * ```ts
   * await audit.acceptLate({ events: [problem.eventId], reason: "An import that ran 20 minutes" });
   * ```
   */
  acceptLate(req: AcceptLateRequest): Promise<AcceptLateReport>;
  /**
   * Removes events older than `retention.keep`, oldest first, except those a
   * legal hold covers and those a sink hasn't sent yet. Calls
   * `retention.archive` with each batch first. With checkpoints on, it
   * removes only events a checkpoint covers, checks them first, and signs a
   * record so `verify()` still passes. Run it from a cron job, after
   * `checkpoint()`. Also run by `opentrail prune`.
   *
   * ```ts
   * const preview = await audit.prune({ dryRun: true }); // removes nothing
   * ```
   */
  prune(opts?: PruneOptions): Promise<PruneReport>;
  /** Legal holds: events a hold covers are never removed by `prune()`. */
  readonly holds: Holds;
  /**
   * Streams the events that match, newest first, as CSV or NDJSON. Use it to
   * hand events to an auditor, or to copy them out before they are removed.
   *
   * ```ts
   * const stream = await audit.export({ format: "csv", organizationId: "org_1" });
   * return new Response(stream, { headers: { "content-type": "text/csv" } });
   * ```
   */
  export(opts: ExportOptions<ActionName<O>>): Promise<ReadableStream<Uint8Array>>;
  /**
   * Forgets one person (GDPR right to erasure): deletes their key, so the
   * personal parts of every event about them can never be read again. Events
   * stay, with ids, actions and times, and `verify()` still passes. New events
   * about them are stored without those parts. Throws when an active legal
   * hold names them, unless `ignoreHolds` is set. Logs `personal_data.erased`.
   * Needs the `personalData` option. Also run by `opentrail erase`.
   *
   * ```ts
   * await audit.erase("user_123", { reason: "Deletion request 2026-881" });
   * ```
   */
  erase(subjectId: string, opts?: EraseOptions): Promise<EraseResult>;
  /** When a person was erased with `erase()`, or `null` when they weren't. */
  erasedAt(subjectId: string): Promise<Date | null>;
  /**
   * Wraps every person's key with the first secret, so the
   * older secrets in the list are no longer needed for personal data. Put
   * the new secret first and run this; checkpoints signed with an old secret
   * still need it to verify. Running it again changes nothing. Needs
   * the `personalData` option. Also run by `opentrail rewrap-keys`.
   */
  rewrapKeys(): Promise<RewrapResult>;
  /**
   * Decrypts events whose personal data is still encrypted: those a sink or
   * `retention.archive` got with `personalData.encryptCopies` on. Events from
   * `query()` and `get()` are decrypted already.
   */
  decrypt<A extends string>(events: AuditEvent<A>[]): Promise<AuditEvent<A>[]>;
  readonly options: O;
  /**
   * The handler's routes, called on the server as the person in `headers`
   * would call them, as Better Auth's `auth.api`: `authorize` decides the
   * scope, and what it hides stays hidden. For a React Server Component:
   * `await audit.api.feed({ headers: await headers() })`. Each plugin
   * endpoint is here by its name. Errors throw an `APIError`. Unlike
   * `audit.query()`, which reads everything, this reads only what the
   * person may read.
   */
  readonly api: OpentrailApi<ActionName<O>> & PluginApi<O>;
  /** Types only: `typeof audit.$Infer.Event`, and the types every plugin's `$Infer` adds. */
  readonly $Infer: { Event: AuditEvent<ActionName<O>>; Action: ActionName<O> } & InferPluginTypes<O>;
  /**
   * Every error code `audit.handler` answers with, as Better Auth's: its own
   * and every plugin's, its own winning when a plugin uses the same name.
   */
  readonly $ERROR_CODES: InferPluginErrorCodes<O> & typeof BASE_ERROR_CODES;
}

const SYSTEM_ACTOR: Actor = { type: "system", id: "system" };
const ACTOR_TYPES: readonly ActorType[] = ["user", "system", "api_key", "agent"];
const MAX_LIMIT = 100;
/**
 * The last date a query asks a database for. They refuse a year past 9999, in the time zone the driver
 * writes, and a year before 1. Events are never outside: the time in an event's id starts in 1970.
 */
const LAST_DATE = Date.UTC(9999, 11, 30);
/** The event `audit.handler` logs for each download from `/export`. */
export const EXPORT_ACTION = "audit_log.exported";
/** Ids, actions, trace ids and idempotency keys are stored in columns of this many characters. */
const MAX_KEY_LENGTH = 255;
const DEFAULT_LIMIT = 50;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function validate(event: AuditEvent, options: OpentrailOptions): void {
  const fail = (msg: string) => {
    throw new OpentrailError("VALIDATION", msg);
  };
  if (!isEventId(event.id)) fail("Event id must be a UUIDv7.");
  if (!(event.occurredAt instanceof Date) || Number.isNaN(event.occurredAt.getTime())) fail("Invalid occurredAt.");
  if (typeof event.action !== "string" || !isValidActionName(event.action)) {
    fail(`Invalid action "${String(event.action)}". Use resource.verb in lower case, e.g. "invoice.updated".`);
  }
  if (
    options.strictActions &&
    !Object.hasOwn(options.actions ?? {}, event.action) &&
    !isRetentionAction(event.action) &&
    event.action !== ERASE_ACTION &&
    event.action !== LATE_ACTION &&
    event.action !== EXPORT_ACTION
  ) {
    fail(`Action "${event.action}" is not declared, and strictActions is on.`);
  }
  if (event.outcome !== "success" && event.outcome !== "failure") fail('outcome must be "success" or "failure".');
  if (!event.actor || !ACTOR_TYPES.includes(event.actor.type))
    fail(`actor.type must be one of ${ACTOR_TYPES.join(", ")}.`);
  if (!isNonEmptyString(event.actor.id)) fail("actor.id must be a non-empty string.");
  if (event.target !== undefined) {
    if (!isNonEmptyString(event.target.type) || !isNonEmptyString(event.target.id)) {
      fail("target needs a non-empty type and id.");
    }
    const declared = options.actions?.[event.action]?.target;
    if (declared !== undefined && event.target.type !== declared) {
      fail(`Action "${event.action}" expects target type "${declared}", got "${event.target.type}".`);
    }
  }
  if (event.organizationId !== undefined && !isNonEmptyString(event.organizationId)) {
    fail("organizationId must be a non-empty string.");
  }
  // These are stored in columns of 255 characters.
  for (const [name, value] of [
    ["action", event.action],
    ["actor.id", event.actor.id],
    ["actor.onBehalfOf", event.actor.onBehalfOf],
    ["target.type", event.target?.type],
    ["target.id", event.target?.id],
    ["organizationId", event.organizationId],
  ] as const) {
    if (typeof value === "string" && value.length > MAX_KEY_LENGTH) {
      fail(`${name} must be at most ${MAX_KEY_LENGTH} characters.`);
    }
  }
  const traceId = event.context?.traceId;
  if (traceId !== undefined && (!isNonEmptyString(traceId) || traceId.length > MAX_KEY_LENGTH)) {
    fail(`context.traceId must be a non-empty string of at most ${MAX_KEY_LENGTH} characters.`);
  }
  if (
    event.idempotencyKey !== undefined &&
    (!isNonEmptyString(event.idempotencyKey) || event.idempotencyKey.length > MAX_KEY_LENGTH)
  ) {
    fail(`idempotencyKey must be a non-empty string of at most ${MAX_KEY_LENGTH} characters.`);
  }
}

/**
 * The event as it is now. The write starts after this, so without a copy an
 * app that doesn't wait for it could still change what is stored.
 */
function snapshot<T extends LogInput<OpentrailOptions, string>>(input: T): T {
  const copy = { ...input };
  if (input.actor) copy.actor = { ...input.actor };
  if (input.target) copy.target = { ...input.target };
  if (input.context) copy.context = { ...input.context };
  if (input.fields) copy.fields = { ...input.fields };
  if (input.metadata) copy.metadata = plainCopy(input.metadata) as Record<string, unknown>;
  if (input.changes) copy.changes = plainCopy(input.changes) as Changes;
  return copy;
}

const keyReused = () =>
  new OpentrailError(
    "VALIDATION",
    "idempotencyKey already used for a different event (another organization, action, actor, target or outcome).",
  );

const keyNotStored = (key: string) =>
  new OpentrailError(
    "VALIDATION",
    `The database didn't store the event with idempotencyKey ${JSON.stringify(key)}, and has no event with exactly that key: ` +
      "it counts the key as the same as a stored one that differs only in case or trailing spaces. " +
      "MySQL and SQL Server compare text that way by default: give the idempotency_key column a binary collation " +
      "(the tables Opentrail generates have one), and don't end keys with spaces.",
  );

/** Whether a stored event with the same idempotency key is the same piece of work. */
function sameWork(a: StoredEvent, b: StoredEvent): boolean {
  return (
    a.organizationId === b.organizationId &&
    a.action === b.action &&
    a.outcome === b.outcome &&
    a.actorType === b.actorType &&
    a.actorId === b.actorId &&
    a.targetType === b.targetType &&
    a.targetId === b.targetId
  );
}

function withoutUndefined<T extends object>(obj: T): T | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return Object.keys(out).length > 0 ? (out as T) : undefined;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Creates the audit instance. Make one, export it, and import it wherever
 * events happen.
 *
 * ```ts
 * export const audit = opentrail({ database: memoryAdapter() });
 * await audit.log({ action: "invoice.updated", target: { type: "invoice", id: "inv_1" } });
 * ```
 */
export function opentrail<const O extends OpentrailOptions>(options: O): Opentrail<O> {
  // Reads match text exactly, even on a database that ignores case (see exact.ts).
  const adapter = withExactQuery(options.database);
  const plugins = options.plugins ?? [];
  checkEndpoints(plugins);
  const logger: Logger = options.logger ?? console;
  const store = createContextStore();
  refuseReplacedSecrets(options);
  checkTrustedOrigins(options.trustedOrigins);
  checkRateLimitOptions(options.rateLimit);
  checkPluginRateLimits(options.plugins ?? []);
  const secrets = unlessBuilding(
    () => resolveSecret(options.secret),
    () => undefined,
  );
  const redactor = createRedactor(options.redact, secrets?.[0]);
  const ipMode = options.ip ?? "full";
  const contextAudience = (() => {
    try {
      return checkBinding(options.contextAudience, "contextAudience");
    } catch (error) {
      throw new OpentrailError("CONFIG", (error as Error).message);
    }
  })();
  const signer = secrets
    ? createContextSigner(secrets, parseDuration(options.contextMaxAge ?? DEFAULT_CONTEXT_MAX_AGE, "contextMaxAge"))
    : undefined;
  function requireSigner(method: string) {
    if (!signer) throw missingSecret(method);
    return signer;
  }

  const pluginCtx: OpentrailContext = {
    options,
    adapter,
    context: () => store.get(),
    logger,
    getPlugin: (id: string) => plugins.find((p) => p.id === id) as never,
    hasPlugin: (id) => plugins.some((p) => p.id === id),
  };
  const schema = opentrailSchema(options);
  // The adapter's renamed columns against the plugins' fields: a typo fails here, not at the first write.
  eventColumns(schema.fields, adapter.fields);
  adapter.configure?.(schema);
  checkRateLimitAdapter(options.rateLimit, adapter);

  let initPromise: Promise<void> | undefined;
  function ensureInit(): Promise<void> {
    if (!initPromise) {
      initPromise = (async () => {
        for (const p of plugins) await p.init?.(pluginCtx);
      })().catch((cause) => {
        initPromise = undefined;
        throw new OpentrailError("PLUGIN", "A plugin failed to start.", { cause });
      });
    }
    return initPromise;
  }

  function buildEvent(input: LogInput<O, string>): AuditEvent {
    const ctx = store.get();
    const { id, ms } = generateId();
    let ip = input.context?.ip ?? ctx?.ip;
    if (ip !== undefined && ipMode === "truncate") ip = truncateIp(ip);
    if (ipMode === "off") ip = undefined;
    const context = withoutUndefined<EventContext>({
      ip,
      userAgent: input.context?.userAgent ?? ctx?.userAgent,
      requestId: input.context?.requestId ?? ctx?.requestId,
      traceId: input.context?.traceId ?? ctx?.traceId,
      source: input.context?.source ?? ctx?.source,
      contextHeader: input.context?.contextHeader ?? ctx?.contextHeader,
    });
    const event: AuditEvent = {
      id,
      occurredAt: new Date(ms),
      action: input.action,
      outcome: input.outcome ?? "success",
      actor: toActor(input.actor ?? ctx?.actor ?? SYSTEM_ACTOR),
      schemaVersion: 1,
    };
    if (input.target) event.target = { ...input.target, id: asId(input.target.id) };
    if (input.changes) event.changes = input.changes;
    if (context) event.context = context;
    const organizationId = input.organizationId ?? ctx?.organizationId;
    if (organizationId !== undefined) event.organizationId = asId(organizationId);
    if (input.metadata) event.metadata = input.metadata;
    if (input.fields) event.fields = { ...input.fields };
    if (input.idempotencyKey !== undefined) event.idempotencyKey = input.idempotencyKey;
    return event;
  }

  /** Before hooks in order, then redaction (always last), then validation. */
  async function prepare(input: LogInput<O, string>): Promise<AuditEvent | null> {
    let event: AuditEvent | null = buildEvent(input);
    for (const p of plugins) {
      if (!p.hooks?.before || event === null) continue;
      try {
        const changed = await p.hooks.before(event, pluginCtx);
        if (changed !== undefined) event = changed;
      } catch (cause) {
        throw new OpentrailError("PLUGIN", `Plugin "${p.id}" failed in its before hook.`, { cause });
      }
      // Delivery and checkpoints read events in id order, so the time must be the one in the id.
      if (event && !(event.occurredAt instanceof Date && event.occurredAt.getTime() === idTimestamp(event.id))) {
        throw new OpentrailError(
          "VALIDATION",
          `Plugin "${p.id}" changed occurredAt or id: occurredAt must be the time in the id.`,
        );
      }
    }
    if (event === null) return null;
    const table = event.target?.type;
    for (const [field, change] of Object.entries(event.changes ?? {})) {
      if (typeof change !== "object" || change === null || !("before" in change || "after" in change)) {
        throw new OpentrailError("VALIDATION", `changes.${field} must be an object with before and after.`);
      }
    }
    if (event.changes) event.changes = await redactor.redactChanges(event.changes, table);
    if (event.metadata) event.metadata = await redactor.redactValue(event.metadata, table);
    if (event.fields) {
      const fields = { ...event.fields };
      for (const [name, value] of Object.entries(fields)) {
        if (schema.fields[name]?.type === "json" && Object.hasOwn(schema.fields, name)) {
          fields[name] = await redactor.redactValue(value, table);
        }
      }
      event.fields = fields;
    }
    // Last, so text a plugin added is storable too.
    event = storableValue(event);
    validate(event, options);
    const fieldError = checkFieldValues(event.fields, schema.fields);
    if (fieldError) throw new OpentrailError("VALIDATION", fieldError);
    return event;
  }

  async function runAfter(stored: StoredEvent[]): Promise<void> {
    if (stored.length === 0) return;
    for (const p of plugins) {
      if (!p.hooks?.after) continue;
      try {
        await p.hooks.after(stored, pluginCtx);
      } catch (error) {
        logger.warn(`[opentrail] Plugin "${p.id}" failed in its after hook.`, error);
      }
    }
  }

  function handleError(error: unknown, opts: WriteOptions | undefined, events: { action: string }[]): void {
    const err =
      error instanceof OpentrailError
        ? error
        : new OpentrailError("WRITE_FAILED", "Failed to write audit event.", { cause: error });
    // An invalid event or a missing option is a bug to fix, not an outage to ride out.
    if (opts?.tx !== undefined || options.onError === "throw" || err.code === "VALIDATION" || err.code === "CONFIG") {
      throw err;
    }
    if (err.code !== "WRITE_FAILED") {
      logger.warn(err.message, err.cause ?? "");
      return;
    }
    const actions = [...new Set(events.map((e) => `"${e.action}"`))];
    const named = actions.length > 3 ? `${actions.slice(0, 3).join(", ")} and others` : actions.join(", ");
    logger.warn(`${err.message} Not stored: ${named}. Reason: ${failureReason(err.cause)}`);
  }

  /**
   * Prepares and inserts the events. Returns one event per input that no
   * plugin dropped, in order: for an idempotency key that was already stored,
   * the event already there. With `personalData` on, the events are stored
   * encrypted and come back decrypted.
   */
  async function write(inputs: LogInput<O, string>[], opts: WriteOptions | undefined): Promise<AuditEvent[]> {
    // Before the first wait.
    const events = inputs.map(snapshot);
    await ensureInit();
    const prepared: AuditEvent[] = [];
    for (const input of events) {
      const event = await prepare(input);
      if (event) prepared.push(event);
    }
    if (prepared.length === 0) return [];
    // The option and not its config: in a build without the secret there is none, and nothing may be stored readable.
    const pd = options.personalData ? await requirePersonalData("log()") : undefined;
    const rows = (pd ? await pd.encrypt(prepared, opts?.tx) : prepared).map(toStoredEvent);

    const fresh: StoredEvent[] = [];
    let results: StoredEvent[] = [];
    // The first event with each key; a repeat inside one batch returns it.
    const firstByKey = new Map<string, StoredEvent>();
    for (const s of rows) {
      if (s.idempotencyKey !== null) {
        const first = firstByKey.get(s.idempotencyKey);
        if (first) {
          if (!sameWork(first, s)) throw keyReused();
          results.push(first);
          continue;
        }
        firstByKey.set(s.idempotencyKey, s);
      }
      fresh.push(s);
      results.push(s);
    }
    if (firstByKey.size > 0 && !adapter.getByIdempotencyKeys) {
      throw new OpentrailError(
        "CONFIG",
        `The "${adapter.id}" adapter doesn't support idempotencyKey. Use the memory, Drizzle, Prisma or Kysely adapter, or add getByIdempotencyKeys to yours.`,
      );
    }
    const txOpts = opts?.tx !== undefined ? { tx: opts.tx } : undefined;
    // One bad key must not store the rest of its batch. Only a write at the same moment can still get
    // past this, and the check after the insert finds that one.
    if (firstByKey.size > 0 && fresh.length > 1 && adapter.getByIdempotencyKeys) {
      let stored: StoredEvent[];
      try {
        stored = await adapter.getByIdempotencyKeys([...firstByKey.keys()], txOpts);
      } catch (cause) {
        throw new OpentrailError("WRITE_FAILED", "Failed to write audit event.", { cause });
      }
      for (const e of stored) {
        const mine = firstByKey.get(e.idempotencyKey ?? "");
        if (mine && !sameWork(e, mine)) throw keyReused();
      }
    }
    let inserted = fresh;
    let reused = false;
    let unmatched: string | undefined;
    try {
      await adapter.insert(fresh, txOpts);
      if (firstByKey.size > 0 && adapter.getByIdempotencyKeys) {
        const stored = await adapter.getByIdempotencyKeys([...firstByKey.keys()], txOpts);
        const byKey = new Map(stored.map((e) => [e.idempotencyKey, e]));
        // An event whose key now holds another id was a repeat: the database kept the first one.
        const replaced = new Map<StoredEvent, StoredEvent>();
        for (const [key, mine] of firstByKey) {
          const existing = byKey.get(key);
          // No event holds exactly this key, so the insert was skipped for one whose key the
          // database counts as the same. Never hand back an event that wasn't stored.
          if (!existing) unmatched ??= key;
          else if (existing.id !== mine.id) {
            // Never hand back another tenant's or another action's event.
            if (sameWork(existing, mine)) replaced.set(mine, existing);
            else reused = true;
          }
        }
        // Only events whose key holds their own id were stored.
        inserted = fresh.filter((e) => e.idempotencyKey === null || byKey.get(e.idempotencyKey)?.id === e.id);
        results = results.map((e) => replaced.get(e) ?? e);
      }
    } catch (cause) {
      throw new OpentrailError("WRITE_FAILED", "Failed to write audit event.", { cause });
    }
    await runAfter(inserted);
    if (unmatched !== undefined) throw keyNotStored(unmatched);
    if (reused) throw keyReused();
    const written = results.map((e) => fromStoredEvent(e));
    // Read back as stored: a part of someone already erased comes back erased.
    return pd ? pd.decrypt(written, opts?.tx) : written;
  }

  /**
   * What one person did, or others did for them: the events with their id as
   * the actor, and those with it as `onBehalfOf`, read as two queries and
   * merged by id. Each reads a full page from the same cursor, so the newest
   * `limit` of the two together are the page, and its last id the next
   * cursor. Adapters only ever see plain filters.
   */
  async function personQuery(q: NormalizedQuery): Promise<AdapterQueryResult> {
    const { actorId, actorType, ...rest } = q;
    const [own, forThem] = await Promise.all([
      adapter.query({ ...rest, actorId: actorId as string, ...(actorType ? { actorType } : {}) }),
      // An onBehalfOf filter of the query's own still applies to both.
      rest.onBehalfOf === undefined || rest.onBehalfOf === actorId
        ? adapter.query({ ...rest, onBehalfOf: actorId as string })
        : Promise.resolve<AdapterQueryResult>({ events: [] }),
    ]);
    const byId = new Map<string, StoredEvent>();
    for (const e of [...own.events, ...forThem.events]) byId.set(e.id, e);
    const all = [...byId.values()].sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const events = all.slice(0, q.limit);
    const more = all.length > q.limit || own.nextCursor !== undefined || forThem.nextCursor !== undefined;
    const last = events[events.length - 1];
    // Every event of either half newer than `last` is on this page, so the next one starts there.
    return more && last ? { events, nextCursor: last.id } : { events };
  }

  function normalizeQuery(q: QueryInput<string>): NormalizedQuery {
    const bad = (msg: string): never => {
      throw new OpentrailError("INVALID_QUERY", msg);
    };
    const limit = q.limit ?? DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1) bad("limit must be a whole number of at least 1.");
    const out: NormalizedQuery = { limit: Math.min(limit, MAX_LIMIT) };
    if (q.target) {
      const id = asId(q.target.id);
      if (!isNonEmptyString(q.target.type) || !isNonEmptyString(id)) bad("target needs a type and an id.");
      out.targetType = q.target.type;
      out.targetId = id;
    }
    if (q.actor) {
      const id = asId(q.actor.id);
      if (!isNonEmptyString(id)) bad("actor needs an id.");
      out.actorId = id;
      if (q.actor.type !== undefined) out.actorType = q.actor.type;
    }
    if (q.action !== undefined) {
      const actions = Array.isArray(q.action) ? q.action : [q.action];
      if (actions.length === 0) bad("action list is empty.");
      out.actions = actions;
    }
    if (q.onBehalfOf !== undefined) {
      const id = asId(q.onBehalfOf);
      if (!isNonEmptyString(id)) bad("onBehalfOf must be a non-empty string.");
      out.onBehalfOf = id;
    }
    if (q.actor?.includeOnBehalfOf !== undefined && typeof q.actor.includeOnBehalfOf !== "boolean") {
      bad("actor.includeOnBehalfOf must be true or false.");
    }
    if ("organizationId" in q) {
      const id = asId(q.organizationId);
      // Often a session with no active organization. Read as "no filter", it would give one tenant every other's events.
      if (!isNonEmptyString(id)) {
        bad(
          `organizationId is ${id === "" ? "empty" : String(id)}. Pass one, or leave organizationId out to read every organization.`,
        );
      }
      out.organizationId = id;
    }
    if (q.traceId !== undefined) {
      if (!isNonEmptyString(q.traceId)) bad("traceId must be a non-empty string.");
      out.traceId = q.traceId;
    }
    if (q.outcome !== undefined) {
      if (q.outcome !== "success" && q.outcome !== "failure") bad('outcome must be "success" or "failure".');
      out.outcome = q.outcome;
    }
    if (q.search !== undefined) {
      if (typeof q.search !== "string") bad("search must be text.");
      const search = q.search.trim();
      if (search.length > MAX_SEARCH_LENGTH) bad(`search must be at most ${MAX_SEARCH_LENGTH} characters.`);
      if (search !== "") out.search = search;
    }
    for (const key of ["from", "to"] as const) {
      const d = q[key];
      if (d === undefined) continue;
      if (!(d instanceof Date) || Number.isNaN(d.getTime())) bad(`${key} must be a valid Date.`);
      out[key] = new Date(Math.min(Math.max(d.getTime(), 0), LAST_DATE));
    }
    if (q.cursor !== undefined) out.cursor = decodeCursor(q.cursor);
    // The same text as it was stored, so the filter finds it and the database takes it.
    return storableValue(out);
  }

  const deliveryTable = options.delivery?.tableName ?? DEFAULT_DELIVERY_TABLE;
  const deliveryWindow = parseDuration(options.delivery?.window ?? "30s", "delivery.window");
  const delivery = createDelivery({
    adapter,
    plugins,
    tableName: deliveryTable,
    window: deliveryWindow,
    lease: parseDuration(options.delivery?.lease ?? "1m", "delivery.lease"),
    deadLetterTable: options.delivery?.deadLetterTableName ?? DEFAULT_DEAD_LETTER_TABLE,
    logger,
    ensureInit,
    toEvents: copies,
    tracer: options.delivery?.tracer,
  });

  // The options are checked now; the code that hashes and verifies loads on first use.
  const checkpointConfig = options.checkpoints
    ? unlessBuilding<CheckpointConfig | undefined>(
        () => resolveCheckpointOptions(options.checkpoints as CheckpointOptions, secrets),
        () => undefined,
      )
    : undefined;
  let checkpoints: Promise<ReturnType<typeof import("./checkpoint").createCheckpoints>> | undefined;
  function requireCheckpoints(method: string) {
    if (!checkpointConfig) {
      throw new OpentrailError(
        "CONFIG",
        `${method} needs the checkpoints option: opentrail({ checkpoints: {} }), with OPENTRAIL_SECRET set.`,
      );
    }
    checkpoints ??= import("./checkpoint").then((m) =>
      m.createCheckpoints({
        adapter,
        config: checkpointConfig,
        ensureInit,
        log: (event) => audit.log(event as unknown as LogInput<O, ActionName<O>>),
        columns: Object.keys(schema.fields),
        ...(retentionConfig ? { retentionTable: retentionConfig.tableName } : {}),
      }),
    );
    return checkpoints;
  }

  const retentionConfig = options.retention ? resolveRetentionOptions(options.retention) : undefined;

  // The options are checked now; the code that encrypts and erases loads on first use.
  const personalDataConfig = options.personalData
    ? unlessBuilding<PersonalDataConfig | undefined>(
        () => resolvePersonalDataOptions(options.personalData as PersonalDataOptions, secrets),
        () => undefined,
      )
    : undefined;
  let personalData: Promise<import("./personal-data").PersonalData> | undefined;
  function requirePersonalData(method: string) {
    if (!personalDataConfig) {
      throw new OpentrailError(
        "CONFIG",
        `${method} needs the personalData option: opentrail({ personalData: {} }), with OPENTRAIL_SECRET set.`,
      );
    }
    personalData ??= import("./personal-data").then((m) =>
      m.createPersonalData({
        adapter,
        config: personalDataConfig,
        ensureInit,
        logger,
        ...(retentionConfig ? { holds: async () => (await requireRetention("erase()")).activeHolds() } : {}),
        log: (event) => audit.log(event as unknown as LogInput<O, ActionName<O>>),
      }),
    );
    return personalData;
  }
  /** Readable events: decrypted when personal data is on. */
  async function readable<A extends string>(events: AuditEvent<A>[]): Promise<AuditEvent<A>[]> {
    return options.personalData ? (await requirePersonalData("query()")).decrypt(events) : events;
  }
  /** Events for sinks and retention.archive: readable, unless encryptCopies is on. */
  async function copies(rows: StoredEvent[]): Promise<AuditEvent[]> {
    const events = rows.map((e) => fromStoredEvent(e));
    return personalDataConfig && !personalDataConfig.encryptCopies ? readable(events) : events;
  }
  let retention: Promise<ReturnType<typeof import("./retention").createRetention>> | undefined;
  function requireRetention(method: string) {
    if (!retentionConfig) {
      throw new OpentrailError(
        "CONFIG",
        `${method} needs the retention option: opentrail({ retention: { keep: "400d" } }).`,
      );
    }
    retention ??= import("./retention").then((m) =>
      m.createRetention({
        adapter,
        config: retentionConfig,
        ensureInit,
        actor: () => store.get()?.actor,
        log: (event) => audit.log(event as LogInput<O, ActionName<O>>),
        toEvents: copies,
        ...(checkpointConfig ? { checkpoints: () => requireCheckpoints("prune()") as Promise<CheckpointPrune> } : {}),
        ...(retentionConfig.waitForDelivery && delivery.sinkCount > 0
          ? {
              delivery: {
                tableName: deliveryTable,
                sinks: plugins.flatMap((p) => (p.sink ? [{ id: p.id, startFrom: p.sink.startFrom }] : [])),
              },
            }
          : {}),
      }),
    );
    return retention;
  }

  async function exportEvents(opts: ExportOptions<string>): Promise<ReadableStream<Uint8Array>> {
    const { format, max, ...filters } = opts ?? ({} as ExportOptions<string>);
    // Check the filters now, so a bad one throws here and not halfway through the stream.
    normalizeQuery({ ...filters, limit: MAX_LIMIT });
    return (await import("./export")).exportStream(format, max, (cursor) =>
      audit.query({ ...filters, limit: MAX_LIMIT, cursor: cursor ?? filters.cursor } as QueryInput<ActionName<O>>),
    );
  }

  // The feed endpoints load on the first request, so apps that only log don't carry them.
  let handler: Promise<Handler> | undefined;
  let warnedNoViewer = false;
  const loadHandler = () =>
    (handler ??= import("./handler").then((m) =>
      m.createHandler({
        basePath: m.normalizeBasePath(options.basePath),
        trustedOrigins: options.trustedOrigins,
        disableCSRFCheck: options.disableCSRFCheck,
        rateLimit: options.rateLimit,
        database: adapter,
        authorize: options.authorize,
        actions: options.actions,
        plugins,
        pluginCtx,
        logger,
        query: async (q) => audit.query(q as QueryInput<ActionName<O>>),
        get: async (id) => audit.get(id),
        recordExport: async (request, scope, { format, count, cut, filters, hidden }) => {
          // What the app's own middleware found out about the request comes first, as for any event in it.
          const { actor, ip, userAgent, requestId, traceId } = store.get() ?? {};
          if (!scope.viewer && !actor && !warnedNoViewer) {
            warnedNoViewer = true;
            logger.warn(
              '[opentrail] Someone downloaded the log, and it was recorded as "system" because authorize doesn\'t say who is reading. Return the person from authorize too, as in { organizationId, viewer: { id: user.id, name: user.name } }.',
            );
          }
          const seen = requestContext(request, { clientIp: options.rateLimit?.clientIp });
          await audit.log({
            action: EXPORT_ACTION,
            ...(scope.viewer ? { actor: scope.viewer } : {}),
            ...(scope.organizationId !== undefined ? { organizationId: scope.organizationId } : {}),
            context: {
              ip: ip ?? seen.ip,
              userAgent: userAgent ?? seen.userAgent,
              requestId: requestId ?? seen.requestId,
              traceId: traceId ?? seen.traceId,
            },
            // Dates as ISO text, and nothing undefined: metadata is plain JSON.
            metadata: {
              format,
              count,
              cut,
              filters: JSON.parse(JSON.stringify(filters)),
              ...(hidden ? { hidden } : {}),
            },
          } as unknown as LogInput<O, ActionName<O>>);
        },
        export: async ({ format, max, hide, signal, ...q }) => {
          const filters = q as QueryInput<string>;
          normalizeQuery({ ...filters, limit: MAX_LIMIT });
          return (await import("./export")).exportFile(format, max, MAX_LIMIT, async (cursor, limit) => {
            // The client has left: reading on would only load the database.
            signal?.throwIfAborted();
            const page = await audit.query({ ...filters, limit, cursor: cursor ?? filters.cursor } as QueryInput<
              ActionName<O>
            >);
            return { ...page, events: page.events.map((e) => hideFields(e, hide)) };
          });
        },
      }),
    ));

  const audit: Opentrail<O> = {
    async log(event, opts) {
      try {
        const [stored] = await write([event as LogInput<O, string>], opts);
        return stored ? (stored as AuditEvent<never>) : null;
      } catch (error) {
        handleError(error, opts, [event]);
        return null;
      }
    },
    async logMany(events, opts) {
      try {
        return (await write(events as LogInput<O, string>[], opts)) as AuditEvent<ActionName<O>>[];
      } catch (error) {
        handleError(error, opts, events);
        return [];
      }
    },
    async query(q = {}) {
      const input = q as QueryInput<string>;
      const normalized = normalizeQuery(input);
      const result = input.actor?.includeOnBehalfOf ? await personQuery(normalized) : await adapter.query(normalized);
      const out: QueryResult<ActionName<O>> = {
        events: await readable(result.events.map((e) => fromStoredEvent<ActionName<O>>(e))),
      };
      if (result.nextCursor) out.nextCursor = encodeCursor(result.nextCursor);
      return out;
    },
    async get(id) {
      if (!isEventId(id)) return null;
      const row = await adapter.get(id);
      return row ? ((await readable([fromStoredEvent<ActionName<O>>(row)]))[0] ?? null) : null;
    },
    withContext: <T>(ctx: RequestContextInput, fn: () => T) =>
      store.run(ctx, () => {
        const result = fn();
        // A Drizzle or Prisma query runs only when awaited. Awaited after run() returns, it
        // would run outside the context, so start it here. A promise is already running.
        if (result instanceof Promise || !isThenable(result)) return result as ContextResult<T>;
        return Promise.resolve(result) as ContextResult<T>;
      }),
    context: () => store.get(),
    async contextHeaders(opts) {
      const s = requireSigner("contextHeaders()");
      const ctx = store.get() ?? {};
      let ip = ipMode === "off" ? undefined : ctx.ip;
      if (ip !== undefined && ipMode === "truncate") ip = truncateIp(ip);
      const value = await s.sign({ ...ctx, ip, traceId: ctx.traceId ?? generateTraceId() }, opts);
      return { [CONTEXT_HEADER]: value };
    },
    async withHeaders<T>(
      headers: HeaderSource | null | undefined,
      fn: () => T,
      opts?: WithHeadersOptions,
    ): Promise<Awaited<T>> {
      const s = requireSigner("withHeaders()");
      const outer = store.get();
      const value = readContextHeader(headers);
      // A header replaces the outer context: nothing outside may fill in what it left out.
      let restored: RequestContext | undefined;
      if (value !== undefined) {
        const result = await s.verify(value, { audience: contextAudience, bind: checkBinding(opts?.bind, "bind") });
        if (result.status === "verified") {
          restored = { ...result.context, contextHeader: "verified" };
          restored.actor ??= { ...SYSTEM_ACTOR };
        } else {
          restored = { actor: { ...SYSTEM_ACTOR }, contextHeader: result.status };
          logger.warn(`[opentrail] Ignored a context header ${REFUSED[result.status]}; events use the system actor.`);
        }
      }
      const extra: RequestContext = { traceId: restored?.traceId ?? outer?.traceId ?? generateTraceId() };
      const source = opts?.source ?? outer?.source;
      if (source !== undefined) extra.source = source;
      return await (restored ? store.replace({ ...restored, ...extra }, fn) : store.run(extra, fn));
    },
    handler: async (request) => (await loadHandler())(request),
    deliver: (opts) => delivery.deliver(opts),
    startDelivery: (opts) => delivery.start(opts),
    deliveryHealth: (opts) => delivery.health(opts),
    deadLetters: (opts) => delivery.deadLetters(opts),
    redeliver: (req) => delivery.redeliver(req),
    checkpoint: async (opts) => (await requireCheckpoints("checkpoint()")).checkpoint(opts),
    verify: async (opts) => (await requireCheckpoints("verify()")).verify(opts),
    acceptLate: async (req) => (await requireCheckpoints("acceptLate()")).acceptLate(req),
    prune: async (opts) => (await requireRetention("prune()")).prune(opts),
    holds: {
      place: async (input) => (await requireRetention("holds.place()")).holds.place(input),
      release: async (id, opts) => (await requireRetention("holds.release()")).holds.release(id, opts),
      list: async (opts) => (await requireRetention("holds.list()")).holds.list(opts),
    },
    export: (opts) => exportEvents(opts as ExportOptions<string>),
    erase: async (subjectId, opts) => (await requirePersonalData("erase()")).erase(subjectId, opts),
    rewrapKeys: async () => (await requirePersonalData("rewrapKeys()")).rewrapKeys(),
    erasedAt: async (subjectId) => (await requirePersonalData("erasedAt()")).erasedAt(subjectId),
    decrypt: async (events) => (await requirePersonalData("decrypt()")).decrypt(events),
    options,
    api: Object.fromEntries(
      [...API_ROUTES, ...plugins.flatMap((p) => Object.keys(p.endpoints ?? {}))].map((name) => [
        name,
        async (input?: ApiCall) => (await loadHandler()).call(name, input),
      ]),
    ) as Opentrail<O>["api"],
    $Infer: {} as Opentrail<O>["$Infer"],
    $ERROR_CODES: Object.assign(
      {},
      ...plugins.map((p) => p.$ERROR_CODES ?? {}),
      BASE_ERROR_CODES,
    ) as Opentrail<O>["$ERROR_CODES"],
  };
  return audit;
}
