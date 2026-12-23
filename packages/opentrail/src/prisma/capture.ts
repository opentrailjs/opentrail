import { Prisma } from "@prisma/client/extension";
import { diff, filterShape, normalize, type Row } from "../capture-values";
import { type Changes, type LogInput, type Opentrail, OpentrailError } from "../index";
import { tableNameRedactor } from "../redact-table";
import { resolveSecret } from "../secret";
import { type AnyPrisma, delegateName, modelName, primaryOf, readProvider, readSchema } from "./client";
import type { GenerateProvider } from "./generate";
import {
  backField,
  type KeyAction,
  modelNames,
  type RelationField,
  readEnumValues,
  readKeyFields,
  readModelKeys,
  readRelationFields,
  readRelations,
} from "./schema";

export interface CaptureModelOptions {
  /**
   * The event target type, e.g. `"invoice"`. Defaults to the model name in
   * snake case (`Invoice` becomes `invoice`, `LineItem` becomes `line_item`).
   * Actions are `<target>.created`, `<target>.updated` and `<target>.deleted`.
   */
  target?: string;
  /** Fields that are never recorded, by their name in the Prisma model, e.g. `["updatedAt"]`. */
  ignore?: readonly string[];
  /** A display name for the target, taken from the row, e.g. `(row) => row.number`. */
  name?: (row: Row) => string | null | undefined;
  /**
   * The fields that identify a row. Read from the schema when left out
   * (`@id`, `@@id`, or else the first `@unique`).
   */
  id?: readonly string[];
}

export interface OpentrailExtensionOptions {
  /** Models to capture, by their name in the Prisma schema (`Invoice` or `invoice`). `true` uses the defaults. */
  models: Record<string, true | CaptureModelOptions>;
  /**
   * The most rows one operation records with values. Above it, Opentrail records
   * one summary event with the filter's fields and the row count. Default 100.
   */
  maxRows?: number;
  /**
   * Outside an interactive `$transaction`, Opentrail runs each update, upsert
   * and delete it records (and each write whose nested data or foreign keys
   * reach a captured model) in a transaction of its own. It locks the rows
   * before reading them, so the event shows that write and nothing else, and
   * the event commits or rolls back with it. These are its limits, as in
   * `$transaction(fn, { timeout, maxWait })`, in milliseconds. Default
   * `{ timeout: 60_000, maxWait: 10_000 }`. `false` turns it off: the rows
   * aren't locked, and the event is written after the change.
   */
  transaction?: false | { timeout?: number; maxWait?: number };
}

interface ModelInfo {
  model: string;
  table: string;
  target: string;
  ignore: Set<string>;
  label: CaptureModelOptions["name"];
  id: string[];
  /** `redact.tables` rules listed under the table name, when the target type differs from it. */
  redact: ((changes: Changes) => Promise<Changes>) | undefined;
  /** False for a model that is followed only for what its foreign keys change in captured models. */
  captured: boolean;
}

/** A foreign key that deletes or changes its rows when a row it points at goes or changes key. */
interface Reference {
  /** The model holding it, and its fields. */
  model: string;
  fields: string[];
  /** The fields it points at. */
  to: string[];
  onDelete: KeyAction;
  onUpdate: KeyAction;
}

interface Scope {
  /** Where Opentrail reads rows: the transaction when there is one. */
  reader: AnyPrisma;
  /** The interactive transaction, for writing the events. */
  tx?: AnyPrisma;
}

/** What Prisma's runtime keeps about a model: its table, and each field's column. */
interface RuntimeModel {
  dbName?: string | null;
  schema?: string | null;
  fields?: { name: string; kind: string; type?: string; dbName?: string | null }[];
}

interface Shared {
  client: AnyPrisma;
  /** The options of the transaction Opentrail opens outside one, or false. */
  transaction: false | { timeout: number; maxWait: number };
  audit: Opentrail<AnyPrisma>;
  maxRows: number;
  models: Map<string, ModelInfo>;
  provider: GenerateProvider | undefined;
  /** Prisma's runtime data model, by model name. */
  runtime: Record<string, RuntimeModel>;
  /** The schema the client was generated from. Undefined when it can't be read. */
  schema: string | undefined;
  /** Relation fields, by model and field. Undefined when the schema can't be read. */
  fields: Map<string, Map<string, RelationField>> | undefined;
  /** The key fields of models that aren't captured, read from the schema when first needed. */
  keys: Map<string, string[]>;
  /** Every field in a key of a model, read from the schema when first needed. */
  keyFields: Map<string, Set<string>>;
  /** The name the database stores for each enum value, by enum. The client has only the values' own names. */
  enums: Map<string, Map<string, string>>;
  /** Foreign keys that change rows, by the model they point at. Undefined when the schema can't be read. */
  references: Map<string, Reference[]> | undefined;
  /** Whether a write to a model can change rows in captured models through foreign keys, by kind and model. */
  reaches: Map<string, boolean>;
  warnedNoSchema: boolean;
}

type Verb = "created" | "updated" | "deleted";
type Event = LogInput<AnyPrisma, string>;

const SEGMENT_PATTERN = /^[a-z][a-z0-9_]*$/;
const WRITES = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
  "delete",
  "deleteMany",
]);

/** `Invoice` -> `invoice`, `LineItem` -> `line_item`. */
export function snakeTarget(model: string): string {
  let s = model
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_");
  if (!/^[a-z]/.test(s)) s = `t_${s}`;
  return s;
}

function describeModels(
  client: AnyPrisma,
  audit: Opentrail<AnyPrisma>,
  options: OpentrailExtensionOptions,
): Map<string, ModelInfo> {
  const schema = readSchema(client);
  const runtimeModels: Record<string, { fields?: { name: string; kind: string }[]; dbName?: string | null }> =
    client?._runtimeDataModel?.models ?? {};
  const out = new Map<string, ModelInfo>();
  const known = [...new Set([...Object.keys(runtimeModels), ...(schema ? modelNames(schema) : [])])];
  for (const [key, opts] of Object.entries(options.models)) {
    const model = modelName(key, known.length > 0 ? known : undefined);
    const o: CaptureModelOptions = opts === true ? {} : opts;
    const fromSchema = schema ? readModelKeys(schema, model) : undefined;
    const runtime = runtimeModels[model];
    if (!fromSchema && !runtime) {
      throw new OpentrailError("CONFIG", `The Prisma client has no model "${model}".`);
    }
    let id = o.id ?? fromSchema?.id ?? [];
    if (id.length === 0 && runtime?.fields?.some((f) => f.name === "id" && f.kind === "scalar")) id = ["id"];
    if (id.length === 0) {
      throw new OpentrailError(
        "CONFIG",
        `Couldn't find the fields that identify a "${model}" row. Pass them as \`id\`, e.g. { id: ["id"] }.`,
      );
    }
    const target = o.target ?? snakeTarget(model);
    if (!SEGMENT_PATTERN.test(target)) {
      throw new OpentrailError(
        "CONFIG",
        `Invalid target "${target}" for model "${model}". Use lower case letters, digits and _.`,
      );
    }
    const fields = runtime?.fields?.map((f) => f.name);
    const unknown = fields ? o.ignore?.find((f) => !fields.includes(f)) : undefined;
    if (fields && unknown !== undefined) {
      throw new OpentrailError(
        "CONFIG",
        `Model "${model}" has no field "${unknown}" to ignore. It has: ${fields.map((f) => `"${f}"`).join(", ")}.`,
      );
    }
    const table = fromSchema?.table ?? runtime?.dbName ?? model;
    out.set(model, {
      model,
      table,
      target,
      ignore: new Set(o.ignore ?? []),
      label: o.name,
      id: [...id],
      redact: tableNameRedactor(audit.options.redact, table, target, resolveSecret(audit.options.secret)),
      captured: true,
    });
  }
  return out;
}

// ---------- rows and keys ----------

function keyOf(info: Pick<ModelInfo, "id">, row: unknown): unknown[] | undefined {
  if (!row || typeof row !== "object") return undefined;
  const key = info.id.map((f) => (row as Row)[f]);
  return key.some((v) => v === undefined || v === null) ? undefined : key;
}

/** The target id: the key itself, or a composite key's parts joined by `:`, with `:` and `\\` escaped by `\\`. */
function keyString(key: unknown[]): string {
  const parts = key.map((v) => String(normalize(v)));
  return parts.length === 1 ? (parts[0] as string) : parts.map((p) => p.replace(/[\\:]/g, "\\$&")).join(":");
}

function fieldsWhere(fields: string[], keys: unknown[][]): Row {
  const [only] = fields;
  if (fields.length === 1 && only) return { [only]: { in: keys.map((k) => k[0]) } };
  return { OR: keys.map((k) => Object.fromEntries(fields.map((f, i) => [f, k[i]]))) };
}

function keyWhere(info: ModelInfo, keys: unknown[][]): Row {
  return fieldsWhere(info.id, keys);
}

/** The fields the app's client leaves out of every result of a model: `new PrismaClient({ omit })`. */
function hiddenFields(client: AnyPrisma, model: string): string[] {
  const omit: Record<string, unknown> = client._globalOmit?.[delegateName(model)] ?? {};
  return Object.keys(omit).filter((field) => omit[field] === true);
}

/** A model's reads, for Opentrail's own use: with every field, those the app's client leaves out too. */
function rowsOf(client: AnyPrisma, model: string): AnyPrisma {
  const rows = client[delegateName(model)];
  const hidden = hiddenFields(client, model);
  if (hidden.length === 0) return rows;
  const omit = Object.fromEntries(hidden.map((field) => [field, false]));
  return {
    findMany: (args: Row) => rows.findMany({ ...args, omit }),
    findUnique: (args: Row) => rows.findUnique({ ...args, omit }),
    count: (args: Row) => rows.count(args),
  };
}

async function rowsByKey(scope: Scope, info: ModelInfo, keys: unknown[][]): Promise<Map<string, Row>> {
  const map = new Map<string, Row>();
  if (keys.length === 0) return map;
  const rows: Row[] = await rowsOf(scope.reader, info.model).findMany({ where: keyWhere(info, keys) });
  for (const row of rows) {
    const key = keyOf(info, row);
    if (key) map.set(keyString(key), row);
  }
  return map;
}

/**
 * The row for each key the app gave, by that key's text. The database may
 * store a key in another form: Postgres writes a uuid in lower case, MySQL
 * drops the trailing spaces of a CHAR. A key with no row of the same text is
 * looked up alone, so the database pairs it with its row by its own rules.
 */
async function rowsForKeys(scope: Scope, info: ModelInfo, keys: unknown[][]): Promise<Map<string, Row>> {
  const stored = await rowsByKey(scope, info, keys);
  const map = new Map<string, Row>();
  for (const key of keys) {
    const id = keyString(key);
    if (map.has(id)) continue;
    const row = stored.get(id) ?? [...(await rowsByKey(scope, info, [key])).values()][0];
    if (row) map.set(id, row);
  }
  return map;
}

/**
 * Makes sure the operation returns the key fields, so Opentrail can find the row
 * again. Returns the fields it added, to take back out of the result.
 */
function withKeys(client: AnyPrisma, info: Pick<ModelInfo, "model" | "id">, args: Row): { args: Row; added: string[] } {
  const added: string[] = [];
  if (args.select && typeof args.select === "object") {
    const select = { ...(args.select as Row) };
    for (const f of info.id) {
      if (!select[f]) {
        select[f] = true;
        added.push(f);
      }
    }
    return added.length > 0 ? { args: { ...args, select }, added } : { args, added };
  }
  // Left out by this call, or by the client in every call that doesn't say otherwise.
  const hidden = Object.fromEntries(hiddenFields(client, info.model).map((f) => [f, true]));
  const omit: Row = { ...hidden, ...(args.omit as Row | undefined) };
  for (const f of info.id) {
    if (omit[f]) {
      omit[f] = false;
      added.push(f);
    }
  }
  return added.length > 0 ? { args: { ...args, omit }, added } : { args, added };
}

function strip(result: unknown, added: string[]): void {
  if (added.length === 0) return;
  const rows = Array.isArray(result) ? result : [result];
  for (const row of rows) {
    if (row && typeof row === "object") for (const f of added) delete (row as Row)[f];
  }
}

function countOf(result: unknown): number | undefined {
  if (Array.isArray(result)) return result.length;
  const count = (result as { count?: unknown } | null)?.count;
  return typeof count === "number" ? count : undefined;
}

// ---------- events ----------

function rowEvent(info: ModelInfo, verb: Verb, row: Row, before: Row | null, after: Row | null): Event {
  const key = keyOf(info, row) ?? [];
  const target: { type: string; id: string; name?: string } = { type: info.target, id: keyString(key) };
  const label = info.label?.(row);
  if (label !== undefined && label !== null && label !== "") target.name = String(label);
  return { action: `${info.target}.${verb}`, target, changes: diff(info.ignore, before, after) };
}

function summaryEvent(
  info: ModelInfo,
  verb: Verb,
  rows: number | undefined,
  filter: string | undefined,
  reason: string,
): Event {
  const metadata: Record<string, unknown> = { summary: true, table: info.table, model: info.model, reason };
  if (rows !== undefined) metadata.rows = rows;
  if (filter !== undefined) metadata.filter = filter;
  return { action: `${info.target}.${verb}`, metadata };
}

/** An event for a row whose values Opentrail couldn't read: it names the row and says why, never nothing. */
function unreadEvent(info: ModelInfo, verb: Verb, key: unknown[], reason: string): Event {
  return {
    action: `${info.target}.${verb}`,
    target: { type: info.target, id: keyString(key) },
    metadata: { table: info.table, model: info.model, reason },
  };
}

/** The same, for a row that can't be read back after the write, for example behind row-level security. */
function unreadable(shared: Shared, info: ModelInfo, verb: Verb, key: unknown[]): Event {
  (shared.audit.options.logger ?? console).warn(
    `[opentrail] A row ${verb} in "${info.model}" couldn't be read back, so its event has no values.`,
  );
  return unreadEvent(info, verb, key, "the row couldn't be read back");
}

async function write(shared: Shared, scope: Scope, info: ModelInfo, events: Event[]): Promise<void> {
  if (events.length === 0) return;
  if (info.redact) {
    for (const event of events) if (event.changes) event.changes = await info.redact(event.changes);
  }
  await shared.audit.logMany(events, scope.tx ? { tx: scope.tx } : undefined);
}

// ---------- row locks ----------

/** How many rows one lock statement names at most. */
const LOCK_CHUNK = 500;

/**
 * Whether Opentrail locks the rows it reads before a write: inside a
 * transaction, on Postgres and MySQL. SQLite lets one writer at a time in.
 */
function canLock(shared: Shared, scope: Scope): boolean {
  return Boolean(scope.tx) && (shared.provider === "pg" || shared.provider === "mysql");
}

function quoteName(provider: GenerateProvider | undefined, name: string): string {
  return provider === "mysql" ? `\`${name.replace(/`/g, "``")}\`` : `"${name.replace(/"/g, '""')}"`;
}

/**
 * A value as an untyped Postgres literal. A bound parameter has a type of
 * its own, and text compared with a uuid column is an error that would abort
 * the app's transaction; Postgres gives a literal the column's type.
 */
function pgLiteral(value: unknown): string {
  let text: string;
  if (value instanceof Date) text = value.toISOString();
  else if (value instanceof Uint8Array)
    text = `\\x${Array.from(value, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  else text = String(value);
  return `E'${text.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

function isPlainValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value !== "object") return true;
  // Date, Bytes, and Prisma's Decimal.
  return (
    value instanceof Date ||
    value instanceof Uint8Array ||
    typeof (value as { toFixed?: unknown }).toFixed === "function"
  );
}

type Lock = "FOR UPDATE" | "FOR NO KEY UPDATE";

/**
 * The lock for rows a write is about to change: the one the write takes
 * itself, never more. On Postgres an update that leaves a row's keys alone
 * lets other transactions add rows that point at it. `FOR UPDATE` would hold
 * those back, and two transactions that each add a row and then update its
 * parent would deadlock. MySQL has only `FOR UPDATE`.
 */
function lockFor(shared: Shared, model: string, kind: "update" | "delete", changed: Iterable<string>): Lock {
  if (shared.provider !== "pg" || kind === "delete") return "FOR UPDATE";
  let keys = shared.keyFields.get(model);
  if (!keys) {
    keys = shared.schema ? readKeyFields(shared.schema, model) : new Set(shared.models.get(model)?.id);
    shared.keyFields.set(model, keys);
  }
  for (const field of changed) if (keys.has(field)) return "FOR UPDATE";
  return "FOR NO KEY UPDATE";
}

function fieldsOf(data: unknown): string[] {
  return data && typeof data === "object" ? Object.keys(data) : [];
}

/**
 * Locks the rows that match any of `matches`, each a set of field values,
 * until the transaction ends: `SELECT 1 ... FOR UPDATE`. Prisma has no API
 * for it, so the table and column names come from its runtime data model.
 */
async function lockRows(shared: Shared, scope: Scope, model: string, matches: Row[], lock: Lock): Promise<void> {
  if (canLock(shared, scope)) await selectRaw(shared, scope, model, matches, "1", lock);
}

/**
 * Whether this transaction updated a row, not inserted it. Postgres puts the
 * transaction that locked a row to update it in the new version's `xmax`; an
 * inserted one has 0. `ON CONFLICT DO UPDATE`, which Prisma upserts with, locks it.
 */
async function updatedHere(shared: Shared, scope: Scope, info: ModelInfo, key: unknown[]): Promise<boolean> {
  if (!scope.tx || shared.provider !== "pg") return false;
  const match = Object.fromEntries(info.id.map((field, i) => [field, key[i]]));
  const [row] = await selectRaw(shared, scope, info.model, [match], "xmax <> 0 AS updated", "");
  return row?.updated === true;
}

/** `SELECT <what>` of the rows that match any of `matches`, a chunk at a time, for what Prisma's API can't ask. */
async function selectRaw(
  shared: Shared,
  scope: Scope,
  model: string,
  matches: Row[],
  what: string,
  lock: Lock | "",
): Promise<Row[]> {
  const out: Row[] = [];
  const provider = shared.provider;
  const runtime = shared.runtime[model];
  const column = (field: string) =>
    quoteName(provider, runtime?.fields?.find((f) => f.name === field)?.dbName ?? field);
  const table =
    (runtime?.schema ? `${quoteName(provider, runtime.schema)}.` : "") + quoteName(provider, runtime?.dbName ?? model);
  const usable = matches.filter((m) => Object.keys(m).length > 0 && Object.values(m).every(isPlainValue));
  for (let i = 0; i < usable.length; i += LOCK_CHUNK) {
    const params: unknown[] = [];
    const value = (field: string, given: unknown) => {
      const type = runtime?.fields?.find((f) => f.name === field && f.kind === "enum")?.type;
      const v = (type && shared.enums.get(type)?.get(String(given))) || given;
      if (provider === "pg") return pgLiteral(v);
      params.push(v);
      return "?";
    };
    const where = usable
      .slice(i, i + LOCK_CHUNK)
      .map(
        (m) =>
          `(${Object.entries(m)
            .map(([f, v]) => `${column(f)} = ${value(f, v)}`)
            .join(" AND ")})`,
      )
      .join(" OR ");
    out.push(...(await scope.tx.$queryRawUnsafe(`SELECT ${what} FROM ${table} WHERE ${where} ${lock}`, ...params)));
  }
  return out;
}

/**
 * The plain field values of a unique `where`, with a compound key such as
 * `invoiceId_lineNo: { ... }` spread out; undefined when it has none.
 */
function uniqueMatch(shared: Shared, model: string, where: unknown): Row | undefined {
  if (!where || typeof where !== "object") return undefined;
  const fields = shared.runtime[model]?.fields ?? [];
  const scalar = new Set(fields.filter((f) => f.kind === "scalar" || f.kind === "enum").map((f) => f.name));
  const named = new Set(fields.map((f) => f.name));
  const out: Row = {};
  for (const [key, value] of Object.entries(where as Row)) {
    if (scalar.has(key)) {
      if (isPlainValue(value)) out[key] = value;
      continue;
    }
    // A compound key's name is no field's name: a relation filter's is.
    if (named.has(key) || key === "AND" || key === "OR" || key === "NOT") continue;
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const parts = Object.entries(value as Row);
    if (parts.length > 0 && parts.every(([f, v]) => scalar.has(f) && isPlainValue(v))) Object.assign(out, value);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The row a unique `where` finds. Inside a transaction it is locked first,
 * so no other write changes it before the write and the read after it.
 * Locking before reading also keeps MySQL from reading an older snapshot.
 * A row that `mayBeMissing`, an upsert's, is read first on MySQL: locking a
 * key that isn't there locks the gap around it, and two transactions that
 * hold the same gap each wait for the other to insert in it.
 */
async function findLocked(
  shared: Shared,
  scope: Scope,
  info: ModelInfo,
  where: unknown,
  lock: Lock,
  mayBeMissing = false,
): Promise<Row | null> {
  if (!canLock(shared, scope)) return findUnique(scope, info, where);
  const match = mayBeMissing && shared.provider === "mysql" ? undefined : uniqueMatch(shared, info.model, where);
  if (match) {
    await lockRows(shared, scope, info.model, [match], lock);
    return findUnique(scope, info, where);
  }
  const row = await findUnique(scope, info, where);
  return row ? ((await relock(shared, scope, info, [row], lock))[0] ?? null) : null;
}

/**
 * Locks rows already read, by key, and reads them again: another write may
 * have changed them, or removed them, between the read and the lock.
 */
async function relock(shared: Shared, scope: Scope, info: ModelInfo, rows: Row[], lock: Lock): Promise<Row[]> {
  if (!canLock(shared, scope) || rows.length === 0 || info.id.length === 0) return rows;
  const keys = rows.map((r) => keyOf(info, r)).filter((k): k is unknown[] => k !== undefined);
  await lockRows(
    shared,
    scope,
    info.model,
    keys.map((k) => Object.fromEntries(info.id.map((f, i) => [f, k[i]]))),
    lock,
  );
  const now = await rowsByKey(scope, info, keys);
  const out: Row[] = [];
  for (const row of rows) {
    const key = keyOf(info, row);
    const fresh = key ? now.get(keyString(key)) : undefined;
    if (fresh) out.push(fresh);
  }
  return out;
}

// ---------- rows foreign keys change ----------

const MAX_DEPTH = 32;
const NOT_COUNTED = "may have changed through a foreign key; not counted";
const FOLLOWED: Record<string, "update" | "delete"> = {
  update: "update",
  updateMany: "update",
  updateManyAndReturn: "update",
  upsert: "update",
  delete: "delete",
  deleteMany: "delete",
};

/** The foreign keys in the schema that delete or change rows, by the model they point at. */
function readReferences(schema: string | undefined): Map<string, Reference[]> | undefined {
  if (!schema) return undefined;
  const out = new Map<string, Reference[]>();
  for (const r of readRelations(schema)) {
    if (r.onDelete === "none" && r.onUpdate === "none") continue;
    const list = out.get(r.references) ?? [];
    list.push({ model: r.model, fields: r.fields, to: r.to, onDelete: r.onDelete, onUpdate: r.onUpdate });
    out.set(r.references, list);
  }
  return out;
}

/**
 * What happens to the rows a relation points at: they are deleted, or some of
 * their fields change (any of them, when `fields` is left out).
 */
interface Change {
  kind: "update" | "delete";
  fields?: Set<string>;
}

/** What a relation does to its own rows when the rows it points at go through `change`, if anything. */
function stepOf(ref: Reference, change: Change): Verb | null {
  if (change.kind === "delete") {
    if (ref.onDelete === "none") return null;
    return ref.onDelete === "cascade" ? "deleted" : "updated";
  }
  if (ref.onUpdate === "none") return null;
  const { fields } = change;
  return !fields || ref.to.some((f) => fields.has(f)) ? "updated" : null;
}

/**
 * What a relation's own rows go through when it deletes or changes them, which
 * sets off the relations that point at them in turn: `SetNull`, `SetDefault`
 * and `onUpdate: Cascade` change its fields.
 */
function changeBelow(ref: Reference, verb: Verb): Change {
  return verb === "deleted" ? { kind: "delete" } : { kind: "update", fields: new Set(ref.fields) };
}

function changeKey(model: string, change: Change): string {
  return `${change.kind}:${model}:${change.fields ? [...change.fields].sort().join(",") : "*"}`;
}

function walk(shared: Shared, model: string, change: Change, seen: Set<string>): boolean {
  const key = changeKey(model, change);
  if (seen.has(key)) return false;
  seen.add(key);
  for (const ref of shared.references?.get(model) ?? []) {
    const verb = stepOf(ref, change);
    if (!verb) continue;
    if (shared.models.has(ref.model) || walk(shared, ref.model, changeBelow(ref, verb), seen)) return true;
  }
  return false;
}

/** Whether a change to rows of a model can change captured rows, through its relations and theirs in turn. */
function reaches(shared: Shared, model: string, change: Change): boolean {
  const memo = changeKey(model, change);
  let found = shared.reaches.get(memo);
  if (found === undefined) {
    found = walk(shared, model, change, new Set());
    shared.reaches.set(memo, found);
  }
  return found;
}

/** The relations a change sets off that can change captured rows. */
function following(shared: Shared, model: string, change: Change): Reference[] {
  return (shared.references?.get(model) ?? []).filter((r) => {
    const verb = stepOf(r, change);
    return verb !== null && (shared.models.has(r.model) || reaches(shared, r.model, changeBelow(r, verb)));
  });
}

/** The foreign keys a write sets off: all of them on a delete, those on the fields it sets on an update. */
function followed(shared: Shared, model: string, kind: "update" | "delete", data?: unknown): Reference[] {
  if (kind === "delete") return following(shared, model, { kind });
  return following(shared, model, { kind, fields: new Set(data && typeof data === "object" ? Object.keys(data) : []) });
}

function warnWithoutSchema(shared: Shared): void {
  if (shared.references || shared.warnedNoSchema) return;
  shared.warnedNoSchema = true;
  (shared.audit.options.logger ?? console).warn(
    "[opentrail] opentrailExtension can't read the Prisma schema from this client, so it can't record the rows " +
      "that foreign keys delete or change in other models (onDelete: Cascade or SetNull, onUpdate: Cascade), " +
      "nor nested writes (data: { lines: { create: [...] } }). " +
      "Please open an issue with your Prisma version.",
  );
}

/** A captured row a foreign key will delete or change, as Opentrail read it first. */
interface Reached {
  row: Row;
  verb: Verb;
}

interface Cascade {
  /** Captured rows a foreign key will delete or change, read before the write, by model and key. */
  rows: Map<string, { info: ModelInfo; rows: Map<string, Reached> }>;
  /** Captured models recorded as one summary: too many rows, or rows Opentrail can't follow. */
  summed: Map<string, { info: ModelInfo; verb: Verb; rows: number | undefined; reason: string }>;
}

function sum(cascade: Cascade, info: ModelInfo, verb: Verb, reason: string, rows?: number): void {
  cascade.rows.delete(info.model);
  const had = cascade.summed.get(info.model);
  if (!had) {
    cascade.summed.set(info.model, { info, verb, rows, reason });
    return;
  }
  had.rows = had.rows !== undefined && rows !== undefined ? had.rows + rows : undefined;
  if (rows === undefined) had.reason = NOT_COUNTED;
}

/** Sums up every captured model below rows that Opentrail doesn't follow one by one. */
function sumBelow(shared: Shared, cascade: Cascade, model: string, change: Change, seen = new Set<string>()): void {
  const key = changeKey(model, change);
  if (seen.has(key)) return;
  seen.add(key);
  for (const ref of following(shared, model, change)) {
    const verb = stepOf(ref, change) as Verb;
    const child = shared.models.get(ref.model);
    if (child) sum(cascade, child, verb, NOT_COUNTED);
    sumBelow(shared, cascade, ref.model, changeBelow(ref, verb), seen);
  }
}

/** For a write summed up as a whole: each captured model its foreign keys reach, as a summary. */
function sumAll(shared: Shared, kind: "update" | "delete", refs: Reference[]): Cascade {
  const cascade: Cascade = { rows: new Map(), summed: new Map() };
  for (const ref of refs) {
    // The write's fields picked the refs already.
    const verb = stepOf(ref, { kind });
    if (!verb) continue;
    const child = shared.models.get(ref.model);
    if (child) sum(cascade, child, verb, NOT_COUNTED);
    sumBelow(shared, cascade, ref.model, changeBelow(ref, verb));
  }
  return cascade;
}

function distinctKeys(rows: Row[], fields: string[]): unknown[][] {
  const out = new Map<string, unknown[]>();
  for (const row of rows) {
    const key = fields.map((f) => row[f]);
    if (key.some((v) => v === null || v === undefined)) continue;
    out.set(JSON.stringify(key.map(normalize)), key);
  }
  return [...out.values()];
}

/**
 * Reads the captured rows the write's foreign keys will delete or change,
 * level by level: the rows a foreign key deletes or changes set off the
 * foreign keys that point at them in turn, through models that aren't
 * captured too.
 */
async function readCascade(
  shared: Shared,
  scope: Scope,
  kind: "update" | "delete",
  rows: Row[],
  refs: Reference[],
): Promise<Cascade> {
  const cascade: Cascade = { rows: new Map(), summed: new Map() };
  const followedRows = new Map<string, Set<string>>();
  // The write's fields picked the refs already.
  let level: { rows: Row[]; refs: Reference[]; change: Change }[] = [{ rows, refs, change: { kind } }];
  for (let depth = 0; level.length > 0; depth++) {
    const next: typeof level = [];
    for (const { rows: parents, refs: those, change } of level) {
      for (const ref of those) {
        const verb = stepOf(ref, change);
        if (!verb) continue;
        const child = shared.models.get(ref.model);
        const below = changeBelow(ref, verb);
        if (depth >= MAX_DEPTH) {
          if (child) sum(cascade, child, verb, NOT_COUNTED);
          sumBelow(shared, cascade, ref.model, below);
          continue;
        }
        const keys = distinctKeys(parents, ref.to);
        if (keys.length === 0) continue;
        const where = fieldsWhere(ref.fields, keys);
        const reader = rowsOf(scope.reader, ref.model);
        let found: Row[] = await reader.findMany({ where, take: shared.maxRows + 1 });
        if (found.length <= shared.maxRows && child) {
          const lock = lockFor(shared, ref.model, verb === "deleted" ? "delete" : "update", ref.fields);
          found = await relock(shared, scope, child, found, lock);
        }
        if (found.length > shared.maxRows) {
          if (child) {
            const counted = await reader.count({ where });
            sum(cascade, child, verb, `more than ${shared.maxRows} rows changed through a foreign key`, counted);
          }
          sumBelow(shared, cascade, ref.model, below);
          continue;
        }
        if (child && !cascade.summed.has(child.model)) {
          const table = cascade.rows.get(child.model) ?? { info: child, rows: new Map<string, Reached>() };
          for (const row of found) {
            const key = keyOf(child, row);
            if (!key) continue;
            const id = keyString(key);
            const had = table.rows.get(id);
            // A row one foreign key deletes and another changes is deleted.
            if (had?.verb !== "deleted") table.rows.set(id, { row: had?.row ?? row, verb });
          }
          cascade.rows.set(child.model, table);
        }
        // The rows it deletes or changes set off the foreign keys that point at them. Each row is followed once.
        const refsBelow = following(shared, ref.model, below);
        if (refsBelow.length === 0) continue;
        const mark = changeKey(ref.model, below);
        const seen = followedRows.get(mark) ?? new Set<string>();
        followedRows.set(mark, seen);
        const fresh = found.filter((row) => {
          const id = JSON.stringify(normalize(row));
          if (seen.has(id)) return false;
          seen.add(id);
          return true;
        });
        if (fresh.length > 0) next.push({ rows: fresh, refs: refsBelow, change: below });
      }
    }
    level = next;
  }
  return cascade;
}

/** Records the rows the foreign keys deleted or changed, read again after the write. */
async function writeCascade(shared: Shared, scope: Scope, from: string, cascade: Cascade): Promise<void> {
  const tag = (event: Event) => {
    event.metadata = { ...(event.metadata ?? {}), cascadeFrom: from };
    return event;
  };
  for (const { info, rows } of cascade.rows.values()) {
    const before = [...rows.values()];
    const after = await rowsByKey(
      scope,
      info,
      before.map(({ row }) => keyOf(info, row) as unknown[]),
    );
    const events: Event[] = [];
    let lost = 0;
    for (const { row, verb } of before) {
      const now = after.get(keyString(keyOf(info, row) as unknown[]));
      if (!now) {
        // Gone: deleted by a foreign key, or a change to the key it points at changed its own key too.
        if (verb === "deleted") events.push(tag(rowEvent(info, "deleted", row, row, null)));
        else lost++;
        continue;
      }
      const event = rowEvent(info, "updated", now, row, now);
      if (Object.keys(event.changes ?? {}).length > 0) events.push(tag(event));
    }
    if (lost > 0) {
      events.push(
        tag(summaryEvent(info, "updated", lost, undefined, "rows changed through a foreign key couldn't be read back")),
      );
    }
    await write(shared, scope, info, events);
  }
  for (const s of cascade.summed.values()) {
    await write(shared, scope, s.info, [tag(summaryEvent(s.info, s.verb, s.rows, undefined, s.reason))]);
  }
}

/** A model that isn't captured, followed only for what its foreign keys change in captured models. */
function otherModel(model: string): ModelInfo {
  return {
    model,
    table: model,
    target: "",
    ignore: new Set(),
    label: undefined,
    id: [],
    redact: undefined,
    captured: false,
  };
}

/** A write to a model that isn't captured, whose foreign keys can delete or change captured rows. */
async function followOnly(shared: Shared, scope: Scope, info: ModelInfo, operation: string, args: Row, run: Run) {
  const kind = FOLLOWED[operation] as "update" | "delete";
  const data = operation === "upsert" ? args.update : args.data;
  const refs = followed(shared, info.model, kind, data);
  if (refs.length === 0) return run(args);
  const lock = lockFor(shared, info.model, kind, fieldsOf(data));
  const single = operation === "delete" || operation === "update" || operation === "upsert";
  // Locked, so no other transaction adds a row that points at them before the write.
  let before: Row[] = single
    ? [await findLocked(shared, scope, info, args.where, lock, operation === "upsert")].filter((r): r is Row =>
        Boolean(r),
      )
    : await rowsOf(scope.reader, info.model).findMany({ where: args.where ?? {}, take: shared.maxRows + 1 });
  if (before.length > shared.maxRows) {
    const result = await run(args);
    await writeCascade(shared, scope, info.model, sumAll(shared, kind, refs));
    return result;
  }
  if (!single) before = await relock(shared, scope, info, before, lock);
  const cascade = before.length > 0 ? await readCascade(shared, scope, kind, before, refs) : undefined;
  const result = await run(args);
  if (cascade) await writeCascade(shared, scope, info.model, cascade);
  if (!single && unreadRows(countOf(result), before.length) > 0) {
    await writeCascade(shared, scope, info.model, sumAll(shared, kind, refs));
  }
  return result;
}

/**
 * Why rows get a summary when the database reports more rows changed than
 * Opentrail read first: another transaction added them while the statement
 * ran. Locks hold the rows read, not rows that don't exist yet.
 */
const UNREAD = "changed, but not there when Opentrail read the rows first: another transaction added them meanwhile";

/** How many rows the statement changed beyond those Opentrail read first, when the database says. */
function unreadRows(changed: number | undefined, read: number): number {
  return changed !== undefined && changed > read ? changed - read : 0;
}

// ---------- nested writes ----------

/** The calls that can hold nested writes in their data. */
const NESTED = new Set(["create", "update", "upsert"]);
/** Nested operations that can make a row. A row Opentrail didn't see before counts as created only after one of these. */
const MAKES = new Set(["create", "createMany", "connectOrCreate", "upsert"]);

/** One relation path a nested write goes down, from the model of the call. */
interface NestedLevel {
  /** The relation fields along it, and the models: `models[0]` is the call's model, `models[i + 1]` the one `fields[i]` reaches. */
  fields: string[];
  models: string[];
  /** The nested operations at its end: create, update, delete, connect... */
  ops: Set<string>;
  /** Unique filters of rows it may bring in: connect, connectOrCreate, upsert and set. */
  brings: Row[];
  /** Filters of the rows its nested deletes and updates aim at: `{}` for every related row. */
  deletes: Row[];
  updates: Row[];
  /** What its nested updates set, for the foreign keys that set off. */
  sets: Row[];
}

function planNested(
  shared: Shared,
  model: string,
  data: unknown,
  fields: string[],
  models: string[],
  levels: Map<string, NestedLevel>,
): void {
  if (!data || typeof data !== "object" || fields.length >= MAX_DEPTH) return;
  for (const [field, value] of Object.entries(data as Row)) {
    const relation = shared.fields?.get(model)?.get(field);
    if (!relation || !value || typeof value !== "object") continue;
    const path = [...fields, field];
    const along = [...models, relation.model];
    const key = path.join(".");
    const level = levels.get(key) ?? {
      fields: path,
      models: along,
      ops: new Set<string>(),
      brings: [],
      deletes: [],
      updates: [],
      sets: [],
    };
    levels.set(key, level);
    const down = (d: unknown) => planNested(shared, relation.model, d, path, along, levels);
    for (const [op, arg] of Object.entries(value as Row)) {
      if (arg === undefined) continue;
      level.ops.add(op);
      for (const item of Array.isArray(arg) ? arg : [arg]) {
        // `delete: true` and `disconnect: true` aim at the one related row of a to-one relation.
        const it = item && typeof item === "object" ? (item as Row) : {};
        switch (op) {
          case "create":
            down(it);
            break;
          case "connectOrCreate":
            level.brings.push(it.where as Row);
            down(it.create);
            break;
          case "upsert":
            if (it.where) level.brings.push(it.where as Row);
            down(it.create);
            down(it.update);
            if (it.update) level.sets.push(it.update as Row);
            break;
          case "update": {
            // A list relation, or `{ where, data }` on a to-one, wraps the data; a bare to-one update is the data.
            const wrapped =
              relation.list || ("data" in it && Object.keys(it).every((k) => k === "where" || k === "data"));
            const d = wrapped ? it.data : it;
            level.updates.push(wrapped ? ((it.where as Row | undefined) ?? {}) : {});
            down(d);
            if (d && typeof d === "object") level.sets.push(d as Row);
            break;
          }
          case "updateMany":
            level.updates.push((it.where as Row | undefined) ?? {});
            if (it.data) level.sets.push(it.data as Row);
            break;
          case "delete":
          case "deleteMany":
            level.deletes.push(it);
            break;
          case "connect":
          case "set":
            level.brings.push(it);
            break;
        }
      }
    }
  }
}

/** The relation paths a create, update or upsert writes down, when one reaches a captured model. */
function nestedLevels(
  shared: Shared,
  model: string,
  operation: string,
  args: Row,
): { levels: Map<string, NestedLevel>; followed: NestedLevel[] } | undefined {
  if (!shared.fields) {
    warnWithoutSchema(shared);
    return undefined;
  }
  const levels = new Map<string, NestedLevel>();
  const data = operation === "upsert" ? [args.create, args.update] : [args.data];
  for (const d of data) planNested(shared, model, d, [], [model], levels);
  const followed = [...levels.values()].filter((level) => followsLevel(shared, level));
  return followed.length > 0 ? { levels, followed } : undefined;
}

function joinedKeys(rows: Row[]): Row {
  return Object.assign({}, ...rows.filter((r) => r && typeof r === "object"));
}

/** Whether a path ends at a captured model, or at writes whose foreign keys reach one. */
function followsLevel(shared: Shared, level: NestedLevel): boolean {
  const end = level.models.at(-1) as string;
  if (shared.models.has(end)) return true;
  if (level.deletes.length > 0 && followed(shared, end, "delete").length > 0) return true;
  return level.sets.length > 0 && followed(shared, end, "update", joinedKeys(level.sets)).length > 0;
}

/** The fields that identify a row of any model: the captured ones', or the schema's. */
function keyFieldsOf(shared: Shared, model: string): string[] {
  const info = shared.models.get(model);
  if (info) return info.id;
  let id = shared.keys.get(model);
  if (!id) {
    id = (shared.schema ? readModelKeys(shared.schema, model)?.id : undefined) ?? [];
    shared.keys.set(model, id);
  }
  return id;
}

function rowWhere(fields: string[], row: Row | undefined): Row | undefined {
  if (!row || fields.length === 0 || fields.some((f) => row[f] === undefined || row[f] === null)) return undefined;
  return Object.fromEntries(fields.map((f) => [f, row[f]]));
}

/**
 * A filter for the rows at the end of the path that hang, through it, off the
 * row of `models[from]` that `where` finds, using the field on the other side
 * of each relation.
 */
function chainWhere(shared: Shared, level: NestedLevel, from: number, where: Row | undefined): Row | undefined {
  if (!where || !shared.fields) return undefined;
  let filter = where;
  for (let i = from; i < level.fields.length; i++) {
    const back = backField(shared.fields, level.models[i] as string, level.fields[i] as string);
    if (!back) return undefined;
    filter = { [back.name]: back.list ? { some: filter } : { is: filter } };
  }
  return filter;
}

interface LevelPlan {
  level: NestedLevel;
  /** The model at its end, when it is captured. */
  info: ModelInfo | undefined;
  /** Its rows before the write: those hanging off the call's row, and those the write may bring in. */
  before: Map<string, Row>;
  /** Set when it has more rows than maxRows, or a path Opentrail can't follow: one summary then. */
  summed: string | undefined;
  cascades: Cascade[];
}

async function readLevel(
  shared: Shared,
  scope: Scope,
  level: NestedLevel,
  levels: Map<string, NestedLevel>,
  top: Row | undefined,
): Promise<LevelPlan> {
  const end = level.models.at(-1) as string;
  const info = shared.models.get(end);
  const plan: LevelPlan = { level, info, before: new Map(), summed: undefined, cascades: [] };
  const reader = rowsOf(scope.reader, end);
  const take = shared.maxRows + 1;
  const idOf = (row: Row) => (info ? keyString(keyOf(info, row) ?? []) : JSON.stringify(normalize(row)));
  const add = (rows: Row[]) => {
    for (const row of rows) plan.before.set(idOf(row), row);
  };
  const under = async (from: number, where: Row | undefined, also?: Row): Promise<Row[]> => {
    const filter = chainWhere(shared, level, from, where);
    if (!filter) {
      plan.summed = "a nested write Opentrail couldn't follow";
      return [];
    }
    return reader.findMany({ where: also ? { AND: [filter, also] } : filter, take });
  };
  const topWhere = top ? rowWhere(keyFieldsOf(shared, level.models[0] as string), top) : undefined;
  // The rows that hang off the call's row now.
  if (top) add(await under(0, topWhere));
  // Rows that hang off a row an earlier step brings in, such as the tasks of a project it connects.
  for (let j = 1; j < level.fields.length; j++) {
    const step = levels.get(level.fields.slice(0, j).join("."));
    const model = level.models[j] as string;
    for (const where of step?.brings ?? []) {
      const brought: Row | null = await rowsOf(scope.reader, model)
        .findUnique({ where })
        .catch(() => null);
      if (brought) add(await under(j, rowWhere(keyFieldsOf(shared, model), brought)));
    }
  }
  // The rows this step brings in itself. A filter Prisma refuses makes the write fail on its own.
  for (const where of level.brings) {
    const row: Row | null = await reader.findUnique({ where }).catch(() => null);
    if (row) add([row]);
  }
  if (plan.before.size > shared.maxRows) plan.summed = `a nested write on more than ${shared.maxRows} related rows`;
  if (plan.summed) return plan;
  if (info) {
    const lock = lockFor(shared, end, level.deletes.length > 0 ? "delete" : "update", level.sets.flatMap(fieldsOf));
    const fresh = await relock(shared, scope, info, [...plan.before.values()], lock);
    plan.before = new Map(fresh.map((row) => [idOf(row), row]));
  }

  // The rows its deletes and updates aim at, for the foreign keys those set off.
  const aimed = async (filters: Row[]): Promise<Row[]> => {
    if (!top) return [];
    const out = new Map<string, Row>();
    for (const f of filters) {
      const rows = await under(0, topWhere, Object.keys(f).length > 0 ? f : undefined).catch(() => [
        ...plan.before.values(),
      ]);
      for (const row of rows) out.set(idOf(row), row);
    }
    return [...out.values()];
  };
  if (level.deletes.length > 0) {
    const refs = followed(shared, end, "delete");
    if (refs.length > 0) {
      const rows = await aimed(level.deletes);
      if (rows.length > 0) {
        plan.cascades.push(await readCascade(shared, scope, "delete", rows, refs));
      }
    }
  }
  if (level.sets.length > 0) {
    const refs = followed(shared, end, "update", joinedKeys(level.sets));
    if (refs.length > 0) {
      const rows = await aimed(level.updates.length > 0 ? level.updates : [{}]);
      if (rows.length > 0) {
        plan.cascades.push(await readCascade(shared, scope, "update", rows, refs));
      }
    }
  }
  return plan;
}

/** Records what a nested write did at the end of one path, read again after the call. */
async function writeLevel(shared: Shared, scope: Scope, plan: LevelPlan, top: Row | undefined): Promise<void> {
  const { info, level } = plan;
  if (info) {
    const ops = [...level.ops];
    const makes = ops.some((op) => MAKES.has(op));
    const verb: Verb = ops.every((op) => MAKES.has(op))
      ? "created"
      : ops.every((op) => op === "delete" || op === "deleteMany")
        ? "deleted"
        : "updated";
    const topWhere = top ? rowWhere(keyFieldsOf(shared, level.models[0] as string), top) : undefined;
    const filter = plan.summed ? undefined : chainWhere(shared, level, 0, topWhere);
    const after: Row[] = filter
      ? await rowsOf(scope.reader, info.model).findMany({ where: filter, take: shared.maxRows + 1 })
      : [];
    const summed =
      plan.summed ??
      (!filter && makes ? "rows of a nested write under a row Opentrail couldn't identify" : undefined) ??
      (after.length > shared.maxRows ? `a nested write on more than ${shared.maxRows} related rows` : undefined);
    if (summed) {
      await write(shared, scope, info, [summaryEvent(info, verb, undefined, undefined, summed)]);
    } else {
      const events: Event[] = [];
      const seen = new Set<string>();
      let unknown = 0;
      for (const row of after) {
        const id = keyString(keyOf(info, row) ?? []);
        seen.add(id);
        const was = plan.before.get(id);
        if (was) {
          const event = rowEvent(info, "updated", row, was, row);
          if (Object.keys(event.changes ?? {}).length > 0) events.push(event);
        } else if (makes) events.push(rowEvent(info, "created", row, null, row));
        else unknown++;
      }
      // Rows no longer tied to the call's row: deleted, or let go (disconnect, set, a connect elsewhere).
      const gone = [...plan.before.entries()].filter(([id]) => !seen.has(id));
      if (gone.length > 0) {
        const now = await rowsByKey(
          scope,
          info,
          gone.map(([, row]) => keyOf(info, row) as unknown[]),
        );
        for (const [id, row] of gone) {
          const next = now.get(id);
          if (!next) {
            events.push(rowEvent(info, "deleted", row, row, null));
            continue;
          }
          const event = rowEvent(info, "updated", next, row, next);
          if (Object.keys(event.changes ?? {}).length > 0) events.push(event);
        }
      }
      if (unknown > 0) {
        events.push(
          summaryEvent(info, "updated", unknown, undefined, "rows a nested write tied to this one, not seen before it"),
        );
      }
      await write(shared, scope, info, events);
    }
  }
  for (const cascade of plan.cascades) {
    await writeCascade(shared, scope, level.models.at(-1) as string, cascade);
  }
}

/**
 * A create, update or upsert whose data writes to related models. Prisma runs
 * those writes inside the one call, so Opentrail reads the related rows along
 * each path before and after it, and records what changed.
 */
async function captureNested(
  shared: Shared,
  scope: Scope,
  model: string,
  operation: string,
  args: Row,
  levels: Map<string, NestedLevel>,
  followedLevels: NestedLevel[],
  run: Run,
): Promise<unknown> {
  const id = keyFieldsOf(shared, model);
  const top: Row | undefined =
    operation === "create"
      ? undefined
      : ((await rowsOf(scope.reader, model)
          .findUnique({ where: args.where })
          .catch(() => null)) ?? undefined);
  const plans: LevelPlan[] = [];
  for (const level of followedLevels) plans.push(await readLevel(shared, scope, level, levels, top));
  // The call's row after the write: its key comes back with the result, even under a select.
  const self = { model, id };
  const k = withKeys(scope.reader, self, args);
  const result = await run(k.args);
  const key = id.length > 0 ? keyOf(self, result) : undefined;
  strip(result, k.added);
  const after = key ? Object.fromEntries(id.map((f, i) => [f, key[i]])) : top;
  for (const plan of plans) await writeLevel(shared, scope, plan, after);
  return result;
}

// ---------- operations ----------

type Run = (args: Row) => Promise<unknown>;

async function captureCreate(shared: Shared, scope: Scope, info: ModelInfo, args: Row, run: Run) {
  const k = withKeys(scope.reader, info, args);
  const result = await run(k.args);
  const key = keyOf(info, result);
  strip(result, k.added);
  if (!key) {
    await write(shared, scope, info, [summaryEvent(info, "created", 1, undefined, "inserted row not identified")]);
    return result;
  }
  const row = (await rowsByKey(scope, info, [key])).get(keyString(key));
  await write(shared, scope, info, [
    row ? rowEvent(info, "created", row, null, row) : unreadable(shared, info, "created", key),
  ]);
  return result;
}

async function captureCreateMany(
  shared: Shared,
  scope: Scope,
  info: ModelInfo,
  args: Row,
  run: Run,
  returning: boolean,
) {
  const data = (Array.isArray(args.data) ? args.data : args.data ? [args.data] : []) as Row[];
  if (data.length > shared.maxRows) {
    const result = await run(args);
    await write(shared, scope, info, [
      summaryEvent(info, "created", countOf(result) ?? data.length, undefined, `more than ${shared.maxRows} rows`),
    ]);
    return result;
  }
  const given = data.map((row) => keyOf(info, row));
  const known = given.every((k) => k !== undefined) ? (given as unknown[][]) : undefined;
  // With skipDuplicates, rows that were already there are skipped, not created.
  const existing = known && args.skipDuplicates ? await rowsForKeys(scope, info, known) : new Map<string, Row>();
  const existed = new Set([...existing.values()].map((row) => keyString(keyOf(info, row) as unknown[])));

  const k = returning ? withKeys(scope.reader, info, args) : { args, added: [] };
  const result = await run(k.args);
  const keys = returning && Array.isArray(result) ? result.map((r) => keyOf(info, r)) : undefined;
  strip(result, k.added);
  const found = keys?.every((key) => key !== undefined) ? (keys as unknown[][]) : known;
  if (!found) {
    (shared.audit.options.logger ?? console).warn(
      `[opentrail] Couldn't tell which rows were created in "${info.model}", so only a summary event was recorded. ` +
        "Set the id in the data, or use createManyAndReturn where your database has it, to record each row.",
    );
    await write(shared, scope, info, [
      summaryEvent(info, "created", countOf(result) ?? data.length, undefined, "inserted rows not identified"),
    ]);
    return result;
  }
  const after = await rowsForKeys(scope, info, found);
  const events: Event[] = [];
  const seen = new Set<string>();
  let missing = 0;
  for (const key of found) {
    const row = after.get(keyString(key));
    if (!row) {
      missing++;
      continue;
    }
    // By the key as stored: a given "tk1  " and the stored "tk1" are the same row.
    const id = keyString(keyOf(info, row) as unknown[]);
    if (seen.has(id) || existed.has(id)) continue;
    seen.add(id);
    events.push(rowEvent(info, "created", row, null, row));
  }
  if (missing > 0) {
    // Created, but not readable back, for example behind row-level security: never drop them silently.
    (shared.audit.options.logger ?? console).warn(
      `[opentrail] ${missing} row(s) created in "${info.model}" couldn't be read back, so a summary event was recorded for them.`,
    );
    events.push(summaryEvent(info, "created", missing, undefined, "inserted rows not read back"));
  }
  await write(shared, scope, info, events);
  return result;
}

async function findUnique(scope: Scope, info: ModelInfo, where: unknown): Promise<Row | null> {
  if (!where || typeof where !== "object") return null;
  return rowsOf(scope.reader, info.model).findUnique({ where });
}

async function captureUpdate(shared: Shared, scope: Scope, info: ModelInfo, args: Row, run: Run) {
  warnWithoutSchema(shared);
  const lock = lockFor(shared, info.model, "update", fieldsOf(args.data));
  const before = await findLocked(shared, scope, info, args.where, lock);
  if (!before) return run(args); // Prisma throws "record not found".
  const refs = followed(shared, info.model, "update", args.data);
  const cascade = refs.length > 0 ? await readCascade(shared, scope, "update", [before], refs) : undefined;
  const k = withKeys(scope.reader, info, args);
  const result = await run(k.args);
  const resultKey = keyOf(info, result);
  strip(result, k.added);
  const beforeKey = keyOf(info, before) as unknown[];
  let after = (await rowsByKey(scope, info, [beforeKey])).get(keyString(beforeKey));
  if (!after && resultKey) after = (await rowsByKey(scope, info, [resultKey])).get(keyString(resultKey));
  const event = after
    ? rowEvent(info, "updated", after, before, after)
    : unreadable(shared, info, "updated", resultKey ?? beforeKey);
  if (!after || Object.keys(event.changes ?? {}).length > 0) await write(shared, scope, info, [event]);
  if (cascade) await writeCascade(shared, scope, info.model, cascade);
  return result;
}

async function captureUpsert(shared: Shared, scope: Scope, info: ModelInfo, args: Row, run: Run) {
  warnWithoutSchema(shared);
  const lock = lockFor(shared, info.model, "update", fieldsOf(args.update));
  const before = await findLocked(shared, scope, info, args.where, lock, true);
  // An upsert that updates sets off the foreign keys on the fields its update changes.
  const refs = before ? followed(shared, info.model, "update", args.update) : [];
  const cascade = before && refs.length > 0 ? await readCascade(shared, scope, "update", [before], refs) : undefined;
  const result = await upsertEvents(shared, scope, info, args, run, before);
  if (cascade) await writeCascade(shared, scope, info.model, cascade);
  return result;
}

async function upsertEvents(shared: Shared, scope: Scope, info: ModelInfo, args: Row, run: Run, before: Row | null) {
  const k = withKeys(scope.reader, info, args);
  const result = await run(k.args);
  const key = keyOf(info, result) ?? (before ? keyOf(info, before) : undefined);
  strip(result, k.added);
  if (!key) {
    await write(shared, scope, info, [
      summaryEvent(info, before ? "updated" : "created", 1, undefined, "upserted row not identified"),
    ]);
    return result;
  }
  const after = (await rowsByKey(scope, info, [key])).get(keyString(key));
  if (!before && (await updatedHere(shared, scope, info, key))) {
    await write(shared, scope, info, [
      unreadEvent(info, "updated", key, "old values not read: another transaction added the row meanwhile"),
    ]);
  } else if (!after) {
    await write(shared, scope, info, [unreadable(shared, info, before ? "updated" : "created", key)]);
  } else if (!before) {
    await write(shared, scope, info, [rowEvent(info, "created", after, null, after)]);
  } else {
    const event = rowEvent(info, "updated", after, before, after);
    if (Object.keys(event.changes ?? {}).length > 0) await write(shared, scope, info, [event]);
  }
  return result;
}

async function captureDelete(shared: Shared, scope: Scope, info: ModelInfo, args: Row, run: Run) {
  warnWithoutSchema(shared);
  const before = await findLocked(shared, scope, info, args.where, lockFor(shared, info.model, "delete", []));
  const refs = before ? followed(shared, info.model, "delete") : [];
  const cascade = before && refs.length > 0 ? await readCascade(shared, scope, "delete", [before], refs) : undefined;
  const result = await run(args);
  if (before) await write(shared, scope, info, [rowEvent(info, "deleted", before, before, null)]);
  if (cascade) await writeCascade(shared, scope, info.model, cascade);
  return result;
}

async function captureMany(
  shared: Shared,
  scope: Scope,
  info: ModelInfo,
  kind: "update" | "delete",
  args: Row,
  run: Run,
  returning: boolean,
) {
  const verb: Verb = kind === "update" ? "updated" : "deleted";
  warnWithoutSchema(shared);
  const refs = followed(shared, info.model, kind, args.data);
  let before: Row[] = await rowsOf(scope.reader, info.model).findMany({
    where: args.where ?? {},
    take: shared.maxRows + 1,
  });
  if (before.length <= shared.maxRows) {
    before = await relock(shared, scope, info, before, lockFor(shared, info.model, kind, fieldsOf(args.data)));
  }
  if (before.length > shared.maxRows) {
    const result = await run(args);
    await write(shared, scope, info, [
      summaryEvent(info, verb, countOf(result), filterShape(args.where), `more than ${shared.maxRows} rows`),
    ]);
    if (refs.length > 0) await writeCascade(shared, scope, info.model, sumAll(shared, kind, refs));
    return result;
  }
  const cascade =
    before.length > 0 && refs.length > 0 ? await readCascade(shared, scope, kind, before, refs) : undefined;
  const k = returning ? withKeys(scope.reader, info, args) : { args, added: [] };
  const result = await run(k.args);
  strip(result, k.added);
  const unread = unreadRows(countOf(result), before.length);
  /** One summary for the rows it changed but didn't read, and one for each model their foreign keys reach. */
  const sumUnread = async () => {
    if (unread === 0) return;
    await write(shared, scope, info, [summaryEvent(info, verb, unread, filterShape(args.where), UNREAD)]);
    if (refs.length > 0) await writeCascade(shared, scope, info.model, sumAll(shared, kind, refs));
  };
  if (before.length === 0) {
    await sumUnread();
    return result;
  }

  const keys = before.map((r) => keyOf(info, r) as unknown[]);
  const now = await rowsByKey(scope, info, keys);
  const events: Event[] = [];
  let missing = 0;
  for (const row of before) {
    const next = now.get(keyString(keyOf(info, row) as unknown[]));
    if (kind === "delete") {
      // With `limit`, some matching rows may still be there.
      if (!next) events.push(rowEvent(info, "deleted", row, row, null));
      continue;
    }
    if (!next) {
      missing++;
      continue;
    }
    const event = rowEvent(info, "updated", next, row, next);
    if (Object.keys(event.changes ?? {}).length > 0) events.push(event);
  }
  if (missing > 0) {
    events.push(summaryEvent(info, "updated", missing, filterShape(args.where), "id changed or row removed"));
  }
  await write(shared, scope, info, events);
  if (cascade) await writeCascade(shared, scope, info.model, cascade);
  await sumUnread();
  return result;
}

// ---------- the extension ----------

/** The writes Opentrail reads rows for before it runs them. */
const READS_FIRST = new Set(["update", "upsert", "delete", "updateMany", "updateManyAndReturn", "deleteMany"]);

function transactionOptions(given: OpentrailExtensionOptions["transaction"]): Shared["transaction"] {
  if (given === false) return false;
  const out = { timeout: given?.timeout ?? 60_000, maxWait: given?.maxWait ?? 10_000 };
  for (const [name, value] of Object.entries(out)) {
    if (!Number.isInteger(value) || value < 1) {
      throw new OpentrailError("CONFIG", `transaction.${name} must be a whole number of milliseconds, at least 1.`);
    }
  }
  return out;
}

interface QueryParams {
  model?: string;
  operation: string;
  args: Row;
  query: (args: Row, internalParams?: InternalParams) => Promise<unknown>;
  __internalParams?: InternalParams;
}

interface InternalParams {
  transaction?: { kind?: string };
  /** Where the caller's result is in the call's, for a relation read from a write: `["select", "team"]`. */
  dataPath?: string[];
}

function scopeFor(shared: Shared, transaction: { kind?: string } | undefined): Scope {
  if (transaction?.kind !== "itx") {
    // No transaction, or a batch `$transaction([...])`: its queries can't be joined, so Opentrail reads
    // before and after it and writes the events once it has committed.
    return { reader: primaryOf(shared.client) };
  }
  const create = shared.client?._createItxClient;
  if (typeof create !== "function") {
    throw new OpentrailError(
      "CONFIG",
      "This Prisma version doesn't let Opentrail read inside an interactive transaction. " +
        "Please open an issue with your Prisma version.",
    );
  }
  const tx = create.call(shared.client, transaction);
  return { reader: tx, tx };
}

/**
 * A Prisma Client extension that records create, update and delete on the
 * listed models, with before and after values.
 *
 * ```ts
 * export const prisma = new PrismaClient({ adapter }).$extends(
 *   opentrailExtension(audit, { models: { Invoice: { ignore: ["updatedAt"] }, Product: true } }),
 * );
 * ```
 *
 * Prisma doesn't give old values, so for updates and deletes Opentrail first
 * reads the rows with the same `where`, and afterwards reads them again by
 * id. Both reads, the change and the event share a transaction, so they
 * commit or roll back together: the app's interactive
 * `prisma.$transaction(async (tx) => ...)`, or outside one, a transaction
 * Opentrail opens (see `transaction`). On Postgres and MySQL the rows are
 * locked, as the write itself locks them, before they are read.
 *
 * Nested writes (`data: { lines: { create: [...] } }`) are recorded for
 * the captured models they reach, from any model: Opentrail reads the related
 * rows along each relation path before and after the call.
 *
 * Rows that foreign keys delete or change in captured models
 * (`onDelete: Cascade` or `SetNull`, `onUpdate: Cascade`) are recorded as
 * well, with `metadata.cascadeFrom` naming the model the write was on.
 *
 * Not recorded: raw SQL (`$executeRaw`, `$queryRaw`), migrations and
 * changes made outside the app.
 */
export function opentrailExtension(audit: Opentrail<AnyPrisma>, options: OpentrailExtensionOptions) {
  const maxRows = options.maxRows ?? 100;
  if (!Number.isInteger(maxRows) || maxRows < 1) {
    throw new OpentrailError("CONFIG", "maxRows must be a whole number of at least 1.");
  }
  if (!options.models || Object.keys(options.models).length === 0) {
    throw new OpentrailError("CONFIG", "opentrailExtension needs at least one model in `models`.");
  }
  const transaction = transactionOptions(options.transaction);
  return Prisma.defineExtension((client) => {
    const schema = readSchema(client);
    const shared: Shared = {
      client,
      transaction,
      audit,
      maxRows,
      models: describeModels(client, audit, options),
      provider: readProvider(client),
      runtime: (client as AnyPrisma)?._runtimeDataModel?.models ?? {},
      schema,
      fields: schema ? readRelationFields(schema) : undefined,
      keys: new Map(),
      keyFields: new Map(),
      enums: schema ? readEnumValues(schema) : new Map(),
      references: readReferences(schema),
      reaches: new Map(),
      warnedNoSchema: false,
    };
    return client.$extends({
      name: "opentrail",
      query: {
        $allModels: {
          async $allOperations(params) {
            const { model, operation, args, query, __internalParams } = params as unknown as QueryParams;
            if (!model || !WRITES.has(operation)) return query(args);
            const a = (args ?? {}) as Row;
            const info = shared.models.get(model);
            const kind = FOLLOWED[operation];
            // Not captured: followed only when its foreign keys may delete or change captured rows.
            const follows = !info && kind !== undefined && reaches(shared, model, { kind });
            const nested = NESTED.has(operation) ? nestedLevels(shared, model, operation, a) : undefined;
            if (!info && !follows && !nested) return query(args);
            const capture = (scope: Scope, run: Run): Promise<unknown> => {
              const one = (x: Row): Promise<unknown> => {
                if (info) return captureOne(shared, scope, info, operation, x, run);
                if (!follows) return run(x);
                return followOnly(
                  shared,
                  scope,
                  { ...otherModel(model), id: keyFieldsOf(shared, model) },
                  operation,
                  x,
                  run,
                );
              };
              if (!nested) return one(a);
              return captureNested(shared, scope, model, operation, a, nested.levels, nested.followed, one);
            };
            const transaction = __internalParams?.transaction;
            // `db.member.update(...).team()` gives the team: Prisma takes it out of the result. Opentrail needs
            // the whole result, for the key of the row written, and takes it out itself afterwards.
            const path = (__internalParams?.dataPath ?? []).filter((step) => step !== "select" && step !== "include");
            const pick = (result: unknown) =>
              path.reduce<unknown>((at, step) => (at as Row | null | undefined)?.[step] ?? null, result);
            if (transaction || !shared.transaction || !(READS_FIRST.has(operation) || nested)) {
              const run: Run = path.length > 0 ? (x) => query(x, { ...__internalParams, dataPath: [] }) : query;
              return capture(scopeFor(shared, transaction), run).then(pick);
            }
            // Outside a transaction: open one, on the client under this extension, so the extensions
            // before it still run. The rows are locked before they are read, and the event commits with the change.
            return shared.client
              .$transaction(
                (tx: AnyPrisma) => capture({ reader: tx, tx }, (x: Row) => tx[delegateName(model)][operation](x)),
                {
                  ...shared.transaction,
                  // MySQL's REPEATABLE READ would read a snapshot from before the lock.
                  ...(shared.provider === "mysql" ? { isolationLevel: "ReadCommitted" } : {}),
                },
              )
              .then(pick);
          },
        },
      },
    });
  });
}

/** One write to a captured model. */
function captureOne(shared: Shared, scope: Scope, info: ModelInfo, operation: string, a: Row, query: Run) {
  switch (operation) {
    case "create":
      return captureCreate(shared, scope, info, a, query);
    case "createMany":
      return captureCreateMany(shared, scope, info, a, query, false);
    case "createManyAndReturn":
      return captureCreateMany(shared, scope, info, a, query, true);
    case "update":
      return captureUpdate(shared, scope, info, a, query);
    case "upsert":
      return captureUpsert(shared, scope, info, a, query);
    case "delete":
      return captureDelete(shared, scope, info, a, query);
    case "updateMany":
      return captureMany(shared, scope, info, "update", a, query, false);
    case "updateManyAndReturn":
      return captureMany(shared, scope, info, "update", a, query, true);
    default:
      return captureMany(shared, scope, info, "delete", a, query, false);
  }
}
