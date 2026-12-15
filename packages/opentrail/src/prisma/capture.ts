import { Prisma } from "@prisma/client/extension";
import { type Changes, type LogInput, type Opentrail, OpentrailError } from "../index";
import { tableNameRedactor } from "../redact-table";
import { type AnyPrisma, delegateName, modelName, readSchema } from "./client";
import { type KeyAction, readModelKeys, readRelations } from "./schema";
import { diff, filterShape, normalize, type Row } from "./values";

export interface CaptureModelOptions {
  /**
   * The event target type, e.g. `"invoice"`. Defaults to the model name in
   * snake case (`Invoice` becomes `invoice`, `LineItem` becomes `line_item`).
   * Actions are `<target>.created`, `<target>.updated` and `<target>.deleted`.
   */
  target?: string;
  /** Fields that are never recorded, by their name in the Prisma model, e.g. `["updatedAt"]`. */
  ignore?: string[];
  /** A display name for the target, taken from the row, e.g. `(row) => row.number`. */
  name?: (row: Row) => string | null | undefined;
  /**
   * The fields that identify a row. Read from the schema when left out
   * (`@id`, `@@id`, or else the first `@unique`).
   */
  id?: string[];
}

export interface OpentrailExtensionOptions {
  /** Models to capture, by their name in the Prisma schema (`Invoice` or `invoice`). `true` uses the defaults. */
  models: Record<string, true | CaptureModelOptions>;
  /**
   * The most rows one operation records with values. Above it, Opentrail records
   * one summary event with the filter's fields and the row count. Default 100.
   */
  maxRows?: number;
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

interface Shared {
  client: AnyPrisma;
  audit: Opentrail<AnyPrisma>;
  maxRows: number;
  models: Map<string, ModelInfo>;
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
  for (const [key, opts] of Object.entries(options.models)) {
    const model = modelName(key);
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
    const table = fromSchema?.table ?? runtime?.dbName ?? model;
    out.set(model, {
      model,
      table,
      target,
      ignore: new Set(o.ignore ?? []),
      label: o.name,
      id,
      redact: tableNameRedactor(audit.options.redact, table, target),
      captured: true,
    });
  }
  return out;
}

// ---------- rows and keys ----------

function keyOf(info: ModelInfo, row: unknown): unknown[] | undefined {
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

function delegate(client: AnyPrisma, info: ModelInfo): AnyPrisma {
  return client[delegateName(info.model)];
}

async function rowsByKey(scope: Scope, info: ModelInfo, keys: unknown[][]): Promise<Map<string, Row>> {
  const map = new Map<string, Row>();
  if (keys.length === 0) return map;
  const rows: Row[] = await delegate(scope.reader, info).findMany({ where: keyWhere(info, keys) });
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
function withKeys(info: ModelInfo, args: Row): { args: Row; added: string[] } {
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
  if (args.omit && typeof args.omit === "object") {
    const omit = { ...(args.omit as Row) };
    for (const f of info.id) {
      if (omit[f]) {
        omit[f] = false;
        added.push(f);
      }
    }
    return added.length > 0 ? { args: { ...args, omit }, added } : { args, added };
  }
  return { args, added };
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

async function write(shared: Shared, scope: Scope, info: ModelInfo, events: Event[]): Promise<void> {
  if (events.length === 0) return;
  if (info.redact) {
    for (const event of events) if (event.changes) event.changes = await info.redact(event.changes);
  }
  await shared.audit.logMany(events, scope.tx ? { tx: scope.tx } : undefined);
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
function readReferences(client: AnyPrisma): Map<string, Reference[]> | undefined {
  const schema = readSchema(client);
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

function walk(shared: Shared, model: string, kind: "update" | "delete", seen: Set<string>): boolean {
  if (seen.has(model)) return false;
  seen.add(model);
  for (const ref of shared.references?.get(model) ?? []) {
    const action = kind === "delete" ? ref.onDelete : ref.onUpdate;
    if (action === "none") continue;
    if (shared.models.has(ref.model)) return true;
    if (kind === "delete" && action === "cascade" && walk(shared, ref.model, "delete", seen)) return true;
  }
  return false;
}

/** Whether deleting rows of a model, or changing the fields its foreign keys point at, can change captured rows. */
function reaches(shared: Shared, model: string, kind: "update" | "delete"): boolean {
  const memo = `${kind}:${model}`;
  let found = shared.reaches.get(memo);
  if (found === undefined) {
    found = walk(shared, model, kind, new Set());
    shared.reaches.set(memo, found);
  }
  return found;
}

/** The foreign keys a write sets off: all of them on a delete, those on the fields it sets on an update. */
function followed(shared: Shared, model: string, kind: "update" | "delete", data?: unknown): Reference[] {
  const refs = shared.references?.get(model) ?? [];
  if (kind === "delete") {
    return refs.filter(
      (r) =>
        r.onDelete !== "none" &&
        (shared.models.has(r.model) || (r.onDelete === "cascade" && reaches(shared, r.model, "delete"))),
    );
  }
  const keys = new Set(data && typeof data === "object" ? Object.keys(data) : []);
  return refs.filter((r) => r.onUpdate !== "none" && r.to.some((f) => keys.has(f)) && shared.models.has(r.model));
}

function warnWithoutSchema(shared: Shared): void {
  if (shared.references || shared.warnedNoSchema) return;
  shared.warnedNoSchema = true;
  (shared.audit.options.logger ?? console).warn(
    "[opentrail] opentrailExtension can't read the Prisma schema from this client, so it can't record the rows " +
      "that foreign keys delete or change in other models (onDelete: Cascade or SetNull, onUpdate: Cascade). " +
      "Please open an issue with your Prisma version.",
  );
}

interface Cascade {
  /** Captured rows a foreign key will delete or change, read before the write, by model and key. */
  rows: Map<string, { info: ModelInfo; rows: Map<string, Row> }>;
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

/** Sums up every captured model below one whose rows Opentrail doesn't follow one by one. */
function sumBelow(shared: Shared, cascade: Cascade, model: string, seen = new Set<string>()): void {
  if (seen.has(model)) return;
  seen.add(model);
  for (const ref of followed(shared, model, "delete")) {
    const child = shared.models.get(ref.model);
    if (child) sum(cascade, child, ref.onDelete === "cascade" ? "deleted" : "updated", NOT_COUNTED);
    if (ref.onDelete === "cascade") sumBelow(shared, cascade, ref.model, seen);
  }
}

/** For a write summed up as a whole: each captured model its foreign keys reach, as a summary. */
function sumAll(shared: Shared, kind: "update" | "delete", refs: Reference[]): Cascade {
  const cascade: Cascade = { rows: new Map(), summed: new Map() };
  for (const ref of refs) {
    const child = shared.models.get(ref.model);
    const deletes = kind === "delete" && ref.onDelete === "cascade";
    if (child) sum(cascade, child, deletes ? "deleted" : "updated", NOT_COUNTED);
    if (deletes) sumBelow(shared, cascade, ref.model);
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
 * level by level: a cascaded delete sets off the foreign keys that point at
 * the rows it removes, through models that aren't captured too. An update
 * follows one level: the rows that point at the fields it changes.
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
  let level = [{ rows, refs }];
  for (let depth = 0; level.length > 0; depth++) {
    const next: { rows: Row[]; refs: Reference[] }[] = [];
    for (const { rows: parents, refs: those } of level) {
      for (const ref of those) {
        const child = shared.models.get(ref.model);
        const deletes = kind === "delete" && ref.onDelete === "cascade";
        const verb: Verb = deletes ? "deleted" : "updated";
        if (depth >= MAX_DEPTH) {
          if (child) sum(cascade, child, verb, NOT_COUNTED);
          if (deletes) sumBelow(shared, cascade, ref.model);
          continue;
        }
        const keys = distinctKeys(parents, ref.to);
        if (keys.length === 0) continue;
        const where = fieldsWhere(ref.fields, keys);
        const reader = scope.reader[delegateName(ref.model)];
        const found: Row[] = await reader.findMany({ where, take: shared.maxRows + 1 });
        if (found.length > shared.maxRows) {
          if (child) {
            const counted = await reader.count({ where });
            sum(cascade, child, verb, `more than ${shared.maxRows} rows changed through a foreign key`, counted);
          }
          if (deletes) sumBelow(shared, cascade, ref.model);
          continue;
        }
        if (child && !cascade.summed.has(child.model)) {
          const table = cascade.rows.get(child.model) ?? { info: child, rows: new Map<string, Row>() };
          for (const row of found) {
            const key = keyOf(child, row);
            if (key) table.rows.set(keyString(key), row);
          }
          cascade.rows.set(child.model, table);
        }
        if (!deletes) continue;
        // The rows it deletes set off the foreign keys that point at them. Each row is followed once.
        const seen = followedRows.get(ref.model) ?? new Set<string>();
        followedRows.set(ref.model, seen);
        const fresh = found.filter((row) => {
          const id = JSON.stringify(normalize(row));
          if (seen.has(id)) return false;
          seen.add(id);
          return true;
        });
        const below = followed(shared, ref.model, "delete");
        if (fresh.length > 0 && below.length > 0) next.push({ rows: fresh, refs: below });
      }
    }
    level = next;
  }
  return cascade;
}

/** Records the rows the foreign keys deleted or changed, read again after the write. */
async function writeCascade(
  shared: Shared,
  scope: Scope,
  from: string,
  kind: "update" | "delete",
  cascade: Cascade,
): Promise<void> {
  const tag = (event: Event) => {
    event.metadata = { ...(event.metadata ?? {}), cascadeFrom: from };
    return event;
  };
  for (const { info, rows } of cascade.rows.values()) {
    const before = [...rows.values()];
    const after = await rowsByKey(
      scope,
      info,
      before.map((r) => keyOf(info, r) as unknown[]),
    );
    const events: Event[] = [];
    let lost = 0;
    for (const row of before) {
      const now = after.get(keyString(keyOf(info, row) as unknown[]));
      if (!now) {
        // Gone: deleted by a foreign key, or, on an update, its key changed with the one it points at.
        if (kind === "delete") events.push(tag(rowEvent(info, "deleted", row, row, null)));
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
  const refs = followed(shared, info.model, kind, operation === "upsert" ? args.update : args.data);
  if (refs.length === 0) return run(args);
  const before: Row[] =
    operation === "delete" || operation === "update" || operation === "upsert"
      ? [await findUnique(scope, info, args.where)].filter((r): r is Row => Boolean(r))
      : await delegate(scope.reader, info).findMany({ where: args.where ?? {}, take: shared.maxRows + 1 });
  if (before.length > shared.maxRows) {
    const result = await run(args);
    await writeCascade(shared, scope, info.model, kind, sumAll(shared, kind, refs));
    return result;
  }
  const cascade = before.length > 0 ? await readCascade(shared, scope, kind, before, refs) : undefined;
  const result = await run(args);
  if (cascade) await writeCascade(shared, scope, info.model, kind, cascade);
  return result;
}

// ---------- operations ----------

type Run = (args: Row) => Promise<unknown>;

async function captureCreate(shared: Shared, scope: Scope, info: ModelInfo, args: Row, run: Run) {
  const k = withKeys(info, args);
  const result = await run(k.args);
  const key = keyOf(info, result);
  strip(result, k.added);
  if (!key) {
    await write(shared, scope, info, [summaryEvent(info, "created", 1, undefined, "inserted row not identified")]);
    return result;
  }
  const row = (await rowsByKey(scope, info, [key])).get(keyString(key));
  if (row) await write(shared, scope, info, [rowEvent(info, "created", row, null, row)]);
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

  const k = returning ? withKeys(info, args) : { args, added: [] };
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
  return delegate(scope.reader, info).findUnique({ where });
}

async function captureUpdate(shared: Shared, scope: Scope, info: ModelInfo, args: Row, run: Run) {
  warnWithoutSchema(shared);
  const before = await findUnique(scope, info, args.where);
  if (!before) return run(args); // Prisma throws "record not found".
  const refs = followed(shared, info.model, "update", args.data);
  const cascade = refs.length > 0 ? await readCascade(shared, scope, "update", [before], refs) : undefined;
  const k = withKeys(info, args);
  const result = await run(k.args);
  const resultKey = keyOf(info, result);
  strip(result, k.added);
  const beforeKey = keyOf(info, before) as unknown[];
  let after = (await rowsByKey(scope, info, [beforeKey])).get(keyString(beforeKey));
  if (!after && resultKey) after = (await rowsByKey(scope, info, [resultKey])).get(keyString(resultKey));
  if (after) {
    const event = rowEvent(info, "updated", after, before, after);
    if (Object.keys(event.changes ?? {}).length > 0) await write(shared, scope, info, [event]);
  }
  if (cascade) await writeCascade(shared, scope, info.model, "update", cascade);
  return result;
}

async function captureUpsert(shared: Shared, scope: Scope, info: ModelInfo, args: Row, run: Run) {
  warnWithoutSchema(shared);
  const before = await findUnique(scope, info, args.where);
  // An upsert that updates sets off the foreign keys on the fields its update changes.
  const refs = before ? followed(shared, info.model, "update", args.update) : [];
  const cascade = before && refs.length > 0 ? await readCascade(shared, scope, "update", [before], refs) : undefined;
  const result = await upsertEvents(shared, scope, info, args, run, before);
  if (cascade) await writeCascade(shared, scope, info.model, "update", cascade);
  return result;
}

async function upsertEvents(shared: Shared, scope: Scope, info: ModelInfo, args: Row, run: Run, before: Row | null) {
  const k = withKeys(info, args);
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
  if (!after) return result;
  if (!before) {
    await write(shared, scope, info, [rowEvent(info, "created", after, null, after)]);
  } else {
    const event = rowEvent(info, "updated", after, before, after);
    if (Object.keys(event.changes ?? {}).length > 0) await write(shared, scope, info, [event]);
  }
  return result;
}

async function captureDelete(shared: Shared, scope: Scope, info: ModelInfo, args: Row, run: Run) {
  warnWithoutSchema(shared);
  const before = await findUnique(scope, info, args.where);
  const refs = before ? followed(shared, info.model, "delete") : [];
  const cascade = before && refs.length > 0 ? await readCascade(shared, scope, "delete", [before], refs) : undefined;
  const result = await run(args);
  if (before) await write(shared, scope, info, [rowEvent(info, "deleted", before, before, null)]);
  if (cascade) await writeCascade(shared, scope, info.model, "delete", cascade);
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
  const before: Row[] = await delegate(scope.reader, info).findMany({
    where: args.where ?? {},
    take: shared.maxRows + 1,
  });
  if (before.length > shared.maxRows) {
    const result = await run(args);
    await write(shared, scope, info, [
      summaryEvent(info, verb, countOf(result), filterShape(args.where), `more than ${shared.maxRows} rows`),
    ]);
    if (refs.length > 0) await writeCascade(shared, scope, info.model, kind, sumAll(shared, kind, refs));
    return result;
  }
  const cascade =
    before.length > 0 && refs.length > 0 ? await readCascade(shared, scope, kind, before, refs) : undefined;
  const k = returning ? withKeys(info, args) : { args, added: [] };
  const result = await run(k.args);
  strip(result, k.added);
  if (before.length === 0) return result;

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
  if (cascade) await writeCascade(shared, scope, info.model, kind, cascade);
  return result;
}

// ---------- the extension ----------

interface QueryParams {
  model?: string;
  operation: string;
  args: Row;
  query: Run;
  __internalParams?: { transaction?: { kind?: string } };
}

function scopeFor(shared: Shared, transaction: { kind?: string } | undefined): Scope {
  if (transaction?.kind !== "itx") {
    // No transaction, or a batch `$transaction([...])`: its queries can't be joined, so Opentrail reads
    // before and after it and writes the events once it has committed.
    return { reader: shared.client };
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
 * id. Inside an interactive `prisma.$transaction(async (tx) => ...)` both
 * reads, the change and the event share the transaction, so they commit or
 * roll back together.
 *
 * Rows that foreign keys delete or change in captured models
 * (`onDelete: Cascade` or `SetNull`, `onUpdate: Cascade`) are recorded as
 * well, with `metadata.cascadeFrom` naming the model the write was on.
 *
 * Not recorded: raw SQL (`$executeRaw`, `$queryRaw`), nested writes to
 * related models (`data: { lines: { create: [...] } }`), migrations and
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
  return Prisma.defineExtension((client) => {
    const shared: Shared = {
      client,
      audit,
      maxRows,
      models: describeModels(client, audit, options),
      references: readReferences(client),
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
            if (!info) {
              // Not captured, but its foreign keys may delete or change captured rows.
              const kind = FOLLOWED[operation];
              if (!kind || !reaches(shared, model, kind)) return query(args);
              return followOnly(
                shared,
                scopeFor(shared, __internalParams?.transaction),
                otherModel(model),
                operation,
                a,
                query,
              );
            }
            const scope = scopeFor(shared, __internalParams?.transaction);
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
          },
        },
      },
    });
  });
}
