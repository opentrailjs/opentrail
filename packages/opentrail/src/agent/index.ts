import { failureReason, OpentrailError } from "../errors";
import type { MaybePromise } from "../integrations";
import type { ContextResult, LogInput, OpentrailOptions } from "../opentrail";
import type { Actor, RequestContext, Target } from "../types";

/** The action recorded for a tool call, unless `action` says otherwise. */
export const TOOL_CALLED = "tool.called";

/**
 * Feed wording for `tool.called`. Spread it into `defineActions` so the feed
 * reads "Support bot used a tool", and so `strictActions` accepts the action.
 */
export const agentActions = {
  [TOOL_CALLED]: { message: "{actor} used a tool" },
} as const;

/** Arguments larger than this, as JSON, are left out of the event and their size is kept instead. */
export const DEFAULT_MAX_ARGUMENTS_SIZE = 8192;
const MAX_ERROR_LENGTH = 500;

/** The part of an audit instance the agent helpers need. */
export interface AgentAuditor {
  log(event: LogInput<OpentrailOptions, string>): Promise<unknown>;
  withContext<T>(ctx: RequestContext, fn: () => T): ContextResult<T>;
  context(): RequestContext | undefined;
  /** Where a failure to record a call is reported. Default `console`. */
  readonly options?: OpentrailOptions;
}

/** Who the agent is. Stored as an actor of type `"agent"`. */
export interface AgentIdentity {
  id: string;
  /** Display name, e.g. `"Support bot"`. */
  name?: string;
}

/** An access token's details, as MCP servers with auth hand them to tools. */
export interface ToolAuthInfo {
  clientId?: string;
  scopes?: string[];
  extra?: Record<string, unknown>;
  [key: string]: unknown;
}

/** One tool call, as the options' functions see it. */
export interface ToolCall<Extra = unknown> {
  /** The tool's name, e.g. `"send_invoice"`. */
  tool: string;
  /** What the agent passed to the tool. */
  arguments: unknown;
  /** The tool call's id, when the framework gives one: the AI SDK's `toolCallId`, or the MCP request id. */
  callId?: string;
  /** The access token's details, when an MCP server checks tokens. */
  auth?: ToolAuthInfo;
  /** What the framework passed next to the arguments: the MCP request context, or the AI SDK's options. */
  extra: Extra;
}

/** A finished tool call: the call, and what came of it. */
export interface ToolCallResult<Extra = unknown> extends ToolCall<Extra> {
  outcome: "success" | "failure";
  /** What the tool returned. Undefined when it threw. */
  result?: unknown;
  /** What the tool threw. */
  error?: unknown;
  /** `true` when the caller stopped reading a streaming tool before it ended. */
  stoppedEarly?: boolean;
  durationMs: number;
}

export interface AgentToolOptions<Extra = unknown> {
  /**
   * The agent. A function can pick it per call, e.g. from the token's client
   * id. `opentrailMcp` falls back to the client id, then to the name the
   * client gave, as `unverified:<name>`. Required for `auditTool` and
   * `opentrailTools`, where nothing else can name the agent.
   */
  agent?: AgentIdentity | ((call: ToolCall<Extra>) => MaybePromise<AgentIdentity | undefined | null>);
  /**
   * The user the agent acts for. Default: the actor already in the context,
   * when it's a user, e.g. the signed-in user that `opentrailHono` set; then,
   * for MCP, the access token's user: `extra.sub`, as OAuth names it, or
   * `extra.userId`.
   */
  onBehalfOf?: (call: ToolCall<Extra>) => MaybePromise<string | undefined | null>;
  /** The tenant. Default: the organization already in the context. */
  organizationId?: (call: ToolCall<Extra>) => MaybePromise<string | undefined | null>;
  /**
   * The action to record. Default `"tool.called"`. A map names one action per
   * tool, e.g. `{ send_invoice: "invoice.sent" }`; other tools keep the default.
   */
  action?: string | Record<string, string> | ((call: ToolCall<Extra>) => string);
  /** The record the call was about, e.g. `{ type: "invoice", id: args.invoiceId }`. */
  target?: (call: ToolCallResult<Extra>) => Target | undefined | null;
  /**
   * Arguments to keep in `metadata.arguments`: `true` for all of them, or
   * the names to keep, such as `["invoiceId"]`. Default `false`: free text
   * such as a prompt can hold anything, and redaction only works on names.
   * Kept arguments are redacted like any metadata; over 8 kB as JSON, they
   * are left out and their size is kept.
   */
  arguments?: boolean | readonly string[];
  /**
   * Store a failed call's error message in `metadata.error`. Default
   * `false`: `metadata.error` is the error's name, such as `TypeError`, or
   * `isError` for an MCP result that reports an error, since a message can
   * hold anything, a database URL or a user's input. `metadata.errorCode` is
   * the error's `code` either way, when it has one.
   */
  errorMessages?: boolean;
  /** Extra metadata for the event, e.g. a short summary of the result. */
  metadata?: (call: ToolCallResult<Extra>) => Record<string, unknown> | undefined;
  /** `context.source` for the call and everything it logs. Default `"mcp"` for MCP and `"agent"` otherwise. */
  source?: string;
}

/** The actor for a call: the agent, acting for a user when there is one. */
async function resolveActor<Extra>(
  call: ToolCall<Extra>,
  options: AgentToolOptions<Extra>,
  outer: RequestContext | undefined,
  fallback: (call: ToolCall<Extra>) => AgentIdentity | undefined,
): Promise<Actor> {
  const agent =
    (typeof options.agent === "function" ? await options.agent(call) : options.agent) ?? fallback(call) ?? undefined;
  if (!agent || typeof agent.id !== "string" || agent.id.length === 0) {
    throw new OpentrailError(
      "CONFIG",
      `No agent for the "${call.tool}" tool call. Pass agent: { id: "..." } to the agent helper.`,
    );
  }
  const outerActor = outer?.actor;
  const onBehalfOf = options.onBehalfOf
    ? await options.onBehalfOf(call)
    : outerActor?.type === "user"
      ? outerActor.id
      : (tokenUser(call.auth) ?? outerActor?.onBehalfOf);
  const actor: Actor = { type: "agent", id: agent.id };
  if (agent.name) actor.name = agent.name;
  if (onBehalfOf) actor.onBehalfOf = onBehalfOf;
  return actor;
}

/** The user an access token was issued to: `extra.sub`, as OAuth names it, or `extra.userId`. */
function tokenUser(auth: ToolAuthInfo | undefined): string | undefined {
  for (const value of [auth?.extra?.sub, auth?.extra?.userId]) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

/** Options for a helper that nothing else can name the agent for. */
export type AgentToolOptionsWithAgent<Extra = unknown> = AgentToolOptions<Extra> &
  Required<Pick<AgentToolOptions<Extra>, "agent">>;

function actionFor<Extra>(call: ToolCall<Extra>, action: AgentToolOptions<Extra>["action"]): string {
  if (action === undefined) return TOOL_CALLED;
  if (typeof action === "string") return action;
  if (typeof action === "function") return action(call);
  return Object.hasOwn(action, call.tool) ? (action[call.tool] as string) : TOOL_CALLED;
}

function argumentsFor(value: unknown, keep: boolean | readonly string[] | undefined): unknown {
  if (keep === undefined || keep === false) return undefined;
  if (keep !== true) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    // fromEntries defines own properties, so a name such as __proto__ stays a plain key.
    value = Object.fromEntries(
      keep
        .filter((name) => Object.hasOwn(value as object, name))
        .map((name) => [name, (value as Record<string, unknown>)[name]]),
    );
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    return "[not JSON]";
  }
  if (json === undefined) return undefined;
  if (json.length > DEFAULT_MAX_ARGUMENTS_SIZE) return `[left out: ${json.length} characters]`;
  return value;
}

/** Same form as `generateTraceId` in the core, kept here so this entry doesn't load the context header code. */
function newTraceId(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "Tool call failed.";
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH - 3)}...` : text;
}

/** A name or code short and plain enough that it can't be free text. */
const PLAIN_WORD = /^[\w$.:-]{1,64}$/;

/** A failed call's error: its name, or its message with `errorMessages`, and its code when it has a plain one. */
function errorFields(error: unknown, messages: boolean): { error: string; errorCode?: string | number } {
  const name = error instanceof Error ? error.name : undefined;
  const out: { error: string; errorCode?: string | number } = {
    error: messages ? errorText(error) : typeof name === "string" && PLAIN_WORD.test(name) ? name : "Error",
  };
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  if ((typeof code === "string" && PLAIN_WORD.test(code)) || (typeof code === "number" && Number.isFinite(code))) {
    out.errorCode = code;
  }
  return out;
}

/** How a helper reads one framework's results. */
interface RunHooks<Extra> {
  /** A result that means failure without throwing, e.g. MCP's `isError`. Returns the error text. */
  failureOf?: (result: unknown) => string | undefined;
  /** `metadata.error` for such a result when error messages are off. */
  failureName?: string;
  /** The agent when the options name none. */
  fallbackAgent?: (call: ToolCall<Extra>) => AgentIdentity | undefined;
  defaultSource: string;
}

/** Records the call. Never throws: a failure to record is warned about, so it can't replace the tool's own result or error. */
type Finish<Extra> = (
  done: Pick<ToolCallResult<Extra>, "outcome" | "result" | "error" | "stoppedEarly">,
) => Promise<void>;

/**
 * Starts a tool call: the context it runs in, with the agent as the actor,
 * and a function that logs the call once it's over.
 */
async function begin<Extra>(
  audit: AgentAuditor,
  call: ToolCall<Extra>,
  options: AgentToolOptions<Extra>,
  hooks: RunHooks<Extra>,
): Promise<{ ctx: RequestContext; finish: Finish<Extra> }> {
  const outer = audit.context();
  const actor = await resolveActor(call, options, outer, hooks.fallbackAgent ?? (() => undefined));
  const organizationId = (await options.organizationId?.(call)) ?? undefined;
  const ctx: RequestContext = {
    actor,
    organizationId,
    source: options.source ?? outer?.source ?? hooks.defaultSource,
    // One trace per call when nothing set one, so the feed shows the call and
    // the changes it made as one item.
    traceId: outer?.traceId ?? newTraceId(),
  };
  const started = Date.now();

  const finish: Finish<Extra> = async (done) => {
    try {
      const finished: ToolCallResult<Extra> = { ...call, ...done, durationMs: Date.now() - started };
      const metadata: Record<string, unknown> = { tool: call.tool };
      if (call.callId !== undefined) metadata.callId = call.callId;
      const args = argumentsFor(call.arguments, options.arguments);
      if (args !== undefined) metadata.arguments = args;
      metadata.durationMs = finished.durationMs;
      if (done.stoppedEarly) metadata.stoppedEarly = true;
      if (finished.outcome === "failure") {
        const messages = options.errorMessages === true;
        if (done.error !== undefined) Object.assign(metadata, errorFields(done.error, messages));
        else {
          const text = hooks.failureOf?.(done.result);
          if (text !== undefined) metadata.error = messages ? text : (hooks.failureName ?? "Error");
        }
      }
      const extra = options.metadata?.(finished);
      const target = options.target?.(finished) ?? undefined;
      await audit.withContext(ctx, () =>
        audit.log({
          action: actionFor(call, options.action),
          outcome: finished.outcome,
          ...(target ? { target } : {}),
          metadata: { ...extra, ...metadata },
        }),
      );
    } catch (error) {
      // A database's error quotes the event, so only its reason is logged.
      const lost = error instanceof OpentrailError && error.code === "WRITE_FAILED";
      const why = lost ? failureReason(error.cause) : error;
      (audit.options?.logger ?? console).warn(`[opentrail] Could not record the "${call.tool}" tool call.`, why);
    }
  };
  return { ctx, finish };
}

/** Runs a tool that returns one result, then logs the call. Returns its result or rethrows what it threw, whether or not the log worked. */
async function runToolCall<Extra, R>(
  audit: AgentAuditor,
  call: ToolCall<Extra>,
  options: AgentToolOptions<Extra>,
  hooks: RunHooks<Extra>,
  fn: () => R,
): Promise<Awaited<R>> {
  const { ctx, finish } = await begin(audit, call, options, hooks);
  let result: Awaited<R>;
  try {
    // Awaiting ContextResult<R> always gives Awaited<R>; TypeScript can't follow the conditional type.
    result = (await audit.withContext(ctx, fn)) as Awaited<R>;
  } catch (error) {
    await finish({ outcome: "failure", error });
    throw error;
  }
  const failure = hooks.failureOf?.(result);
  await finish(failure !== undefined ? { outcome: "failure", result } : { outcome: "success", result });
  return result;
}

/**
 * Runs a tool that streams its results (an AI SDK tool written as
 * `async function*`), then logs the call when the stream ends. The last value
 * is the result. When the caller stops reading early, the tool's stream is
 * closed and the call is logged with `stoppedEarly`.
 */
async function* streamToolCall<Extra>(
  audit: AgentAuditor,
  call: ToolCall<Extra>,
  options: AgentToolOptions<Extra>,
  hooks: RunHooks<Extra>,
  fn: () => AsyncIterable<unknown>,
): AsyncGenerator<unknown, void, undefined> {
  const { ctx, finish } = await begin(audit, call, options, hooks);
  let it: AsyncIterator<unknown> | undefined;
  // The tool's stream is open while the caller holds a value: it must be closed if the caller stops there.
  let open = false;
  let last: unknown;
  let done: Parameters<Finish<Extra>>[0] | undefined;
  try {
    const stream = audit.withContext(ctx, fn)[Symbol.asyncIterator]();
    it = stream;
    while (true) {
      open = false;
      const next = await audit.withContext(ctx, () => stream.next());
      if (next.done) break;
      open = true;
      last = next.value;
      yield next.value;
    }
    done = { outcome: "success", result: last };
  } catch (error) {
    done = { outcome: "failure", error };
    throw error;
  } finally {
    let closeError: { error: unknown } | undefined;
    if (open) {
      try {
        await audit.withContext(ctx, async () => it?.return?.());
      } catch (error) {
        closeError = { error };
      }
    }
    await finish(
      done ??
        (closeError ? { outcome: "failure", ...closeError } : { outcome: "success", result: last, stoppedEarly: true }),
    );
    // biome-ignore lint/correctness/noUnsafeFinally: the tool's own error when closing its stream is passed on.
    if (closeError && !done) throw closeError.error;
  }
}

/**
 * The result of a tool that isn't an `async function*`. When it returned a
 * stream anyway, such as `(input) => report(input)`, reads it to the end and
 * gives its last value, which is what the AI SDK takes as the result. The call
 * already answered with a promise by then, so the framework would send the
 * stream itself to the model, as `{}`.
 */
async function lastValue(result: unknown): Promise<unknown> {
  const value = await result;
  if (typeof (value as AsyncIterable<unknown> | null | undefined)?.[Symbol.asyncIterator] !== "function") return value;
  let last: unknown;
  for await (const next of value as AsyncIterable<unknown>) last = next;
  return last;
}

function isAsyncGeneratorFunction(fn: unknown): boolean {
  return typeof fn === "function" && fn.constructor?.name === "AsyncGeneratorFunction";
}

/**
 * Wraps one tool function, so every call runs as the agent and is logged as
 * `tool.called`. For agent frameworks without their own helper here.
 *
 * ```ts
 * const sendInvoice = auditTool(audit, "send_invoice", (args: { id: string }) => send(args.id), {
 *   agent: { id: "billing-bot", name: "Billing bot" },
 * });
 * ```
 */
export function auditTool<Args, R>(
  audit: AgentAuditor,
  name: string,
  fn: (args: Args) => R,
  options: AgentToolOptionsWithAgent<undefined>,
): (args: Args) => Promise<Awaited<R>> {
  // Called from JavaScript without options, the call still says the agent is missing.
  const opts: AgentToolOptions<undefined> = options ?? {};
  return (args) =>
    runToolCall(audit, { tool: name, arguments: args, extra: undefined }, opts, { defaultSource: "agent" }, () =>
      fn(args),
    );
}

/** What the AI SDK passes to `execute` next to the input. */
export interface AiToolOptions {
  toolCallId?: string;
  [key: string]: unknown;
}

type AnyExecute = (input: never, options: never) => unknown;

/**
 * Wraps the `execute` of every tool in a record, as the Vercel AI SDK
 * and similar frameworks define tools. Tools without `execute` are kept as they are.
 *
 * ```ts
 * const result = streamText({
 *   model,
 *   tools: opentrailTools(audit, { sendInvoice, refund }, { agent: { id: "support-bot" } }),
 * });
 * ```
 */
export function opentrailTools<T extends Record<string, { execute?: AnyExecute }>>(
  audit: AgentAuditor,
  tools: T,
  options: AgentToolOptionsWithAgent<AiToolOptions | undefined>,
): T {
  // As in auditTool: without options, each call says the agent is missing.
  const agentOptions: AgentToolOptions<AiToolOptions | undefined> = options ?? {};
  const out: Record<string, unknown> = {};
  for (const [name, tool] of Object.entries(tools)) {
    const execute = tool.execute as ((input: unknown, opts?: AiToolOptions) => unknown) | undefined;
    if (typeof execute !== "function") {
      out[name] = tool;
      continue;
    }
    // A tool that streams (`async function*`) must return its stream at once,
    // so the framework sees a stream and not a promise.
    const streams = isAsyncGeneratorFunction(execute);
    const hooks = { defaultSource: "agent" };
    out[name] = {
      ...tool,
      execute: (input: unknown, opts?: AiToolOptions) => {
        const call: ToolCall<AiToolOptions | undefined> = {
          tool: name,
          arguments: input,
          callId: typeof opts?.toolCallId === "string" ? opts.toolCallId : undefined,
          extra: opts,
        };
        const run = () => execute.call(tool, input, opts);
        return streams
          ? streamToolCall(audit, call, agentOptions, hooks, run as () => AsyncIterable<unknown>)
          : runToolCall(audit, call, agentOptions, hooks, () => lastValue(run()));
      },
    };
  }
  return out as T;
}

/**
 * What MCP passes to a tool handler next to the arguments. Version 1 of the
 * SDK (`@modelcontextprotocol/sdk`) and version 2 (`@modelcontextprotocol/server`)
 * name the parts differently; `call.auth` and `call.callId` read both.
 */
export interface McpToolContext {
  /** Version 1: the access token, when the server checks tokens. */
  authInfo?: ToolAuthInfo;
  /** Version 1: the JSON-RPC request id. */
  requestId?: string | number;
  /** Version 2: the request. */
  mcpReq?: { id?: string | number };
  /** Version 2: the HTTP request and access token. */
  http?: { authInfo?: ToolAuthInfo };
  sessionId?: string;
  [key: string]: unknown;
}

/** The parts of an MCP server the helper uses. Both SDK versions' `McpServer` fit. */
export interface McpServerLike {
  registerTool(name: string, config: unknown, cb: (...args: never[]) => unknown): unknown;
  /** Version 1 only, deprecated there. */
  tool?(name: string, ...rest: unknown[]): unknown;
  /** The underlying server, to read the client's name from. */
  server?: { getClientVersion?(): { name?: string; version?: string } | undefined };
}

const WRAPPED = Symbol.for("opentrail.mcp");

function mcpFailure(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null || (result as { isError?: unknown }).isError !== true) {
    return undefined;
  }
  const content = (result as { content?: unknown }).content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
        return errorText(part.text);
      }
    }
  }
  return "The tool returned an error.";
}

/**
 * Logs every tool call on an MCP server. Call it once, before the tools are
 * registered: each tool registered after it runs as the agent, and each call
 * is logged as `tool.called` with its outcome. A result with `isError: true`
 * counts as a failure.
 *
 * ```ts
 * const server = new McpServer({ name: "billing", version: "1.0.0" });
 * opentrailMcp(audit, server, { agent: { id: "billing-mcp", name: "Billing assistant" } });
 * server.registerTool("send_invoice", { inputSchema: { id: z.string() } }, async ({ id }) => { ... });
 * ```
 *
 * Without `agent`, the agent is the access token's client id, then the name
 * the client gave when it connected, as `unverified:<name>`: without a token
 * any client can claim any name.
 */
export function opentrailMcp<S extends McpServerLike>(
  audit: AgentAuditor,
  server: S,
  options: AgentToolOptions<McpToolContext> = {},
): S {
  const target = server as S & { [WRAPPED]?: true };
  if (target[WRAPPED]) return server;
  target[WRAPPED] = true;

  const fallbackAgent = (call: ToolCall<McpToolContext>): AgentIdentity | undefined => {
    if (call.auth?.clientId) return { id: call.auth.clientId };
    // Any client can give any name, so it is marked as unchecked and can't pass for a real agent id.
    const client = server.server?.getClientVersion?.();
    return client?.name ? { id: `unverified:${client.name}`, name: client.name } : undefined;
  };

  const wrap =
    (called: { name: string }, cb: (...params: unknown[]) => unknown) =>
    (...params: unknown[]) => {
      // MCP calls (args, ctx) for a tool with an input schema, and (ctx) without one.
      const extra = (params.length >= 2 ? params[params.length - 1] : params[0]) as McpToolContext | undefined;
      const args = params.length >= 2 ? params[0] : undefined;
      const id = extra?.mcpReq?.id ?? extra?.requestId;
      return runToolCall(
        audit,
        {
          tool: called.name,
          arguments: args,
          callId: id === undefined ? undefined : String(id),
          auth: extra?.authInfo ?? extra?.http?.authInfo,
          extra: (extra ?? {}) as McpToolContext,
        },
        options,
        { defaultSource: "mcp", failureOf: mcpFailure, failureName: "isError", fallbackAgent },
        () => cb(...params),
      );
    };

  /** Keeps a registered tool logged when its `update()` gives it another function or name. */
  const follow = (called: { name: string }, registered: unknown) => {
    const tool = registered as { update?: (updates: { name?: unknown; callback?: unknown }) => void } | undefined;
    if (typeof tool?.update !== "function") return registered;
    const update = tool.update;
    tool.update = (updates) => {
      const cb = updates?.callback;
      const wrapped = typeof cb === "function" ? { callback: wrap(called, cb as (...p: unknown[]) => unknown) } : {};
      update.call(tool, { ...updates, ...wrapped });
      if (typeof updates?.name === "string" && updates.name) called.name = updates.name;
    };
    return registered;
  };

  const registerTool = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  (server as { registerTool: unknown }).registerTool = (name: string, config: unknown, cb: unknown) => {
    const called = { name };
    const logged = typeof cb === "function" ? wrap(called, cb as (...p: unknown[]) => unknown) : cb;
    return follow(called, registerTool(name, config, logged));
  };

  if (typeof server.tool === "function") {
    const tool = server.tool.bind(server) as (...args: unknown[]) => unknown;
    // The callback is always the last argument of `tool()`.
    (server as { tool: unknown }).tool = (name: string, ...rest: unknown[]) => {
      const called = { name };
      const last = rest[rest.length - 1];
      if (typeof last === "function") rest[rest.length - 1] = wrap(called, last as (...p: unknown[]) => unknown);
      return follow(called, tool(name, ...rest));
    };
  }
  return server;
}
