import {
  and,
  Column,
  count,
  entityKind,
  eq,
  getTableColumns,
  getTableName,
  inArray,
  is,
  or,
  Param,
  Placeholder,
  QueryPromise,
  SQL,
  sql,
  Table,
} from "drizzle-orm";
import { MySqlTransaction, getTableConfig as mysqlTableConfig } from "drizzle-orm/mysql-core";
import { PgTransaction, getTableConfig as pgTableConfig } from "drizzle-orm/pg-core";
import { SQLiteTransaction, getTableConfig as sqliteTableConfig } from "drizzle-orm/sqlite-core";
import { diff, normalize, stableString } from "../capture-values";
import { type Changes, type LogInput, type Opentrail, OpentrailError } from "../index";
import { tableNameRedactor } from "../redact-table";
import { resolveSecret } from "../secret";
import { type AnyDrizzle, detectProvider, primaryOf } from "./dialect";
import type { DrizzleProvider } from "./schema";

type Row = Record<string, unknown>;

export interface CaptureTableOptions {
  /**
   * The event target type, e.g. `"invoice"`. Defaults to the table name in
   * singular form (`invoices` becomes `invoice`). Actions are
   * `<target>.created`, `<target>.updated` and `<target>.deleted`.
   */
  target?: string;
  /** Fields that are never recorded, by their key in the Drizzle table, e.g. `["updatedAt"]`. */
  ignore?: readonly string[];
  /** A display name for the target, taken from the row, e.g. `(row) => row.number`. */
  name?: (row: Row) => string | null | undefined;
}

export interface WithAuditOptions {
  /**
   * Tables to capture, by database table name. `true` uses the defaults. A
   * table in a database schema is `"crm.users"`, or just `"users"` when no
   * other table in your Drizzle schema has that name.
   */
  tables: Record<string, true | CaptureTableOptions>;
  /**
   * The most rows one statement records with values. Above it, Opentrail records
   * one summary event with the filter and row count. Default 100.
   */
  maxRows?: number;
  /**
   * Your Drizzle schema, the object you pass to `drizzle(client, { schema })`.
   * Opentrail reads its foreign keys, so rows that `ON DELETE CASCADE`,
   * `SET NULL`, `SET DEFAULT` or `ON UPDATE CASCADE` change in captured
   * tables are recorded too, also when the statement is on a table that
   * isn't captured. It also checks the names in `tables` and `ignore`
   * against it, so a misspelled one is an error when your app starts. Taken from the db when it was made with `{ schema }`.
   */
  schema?: Record<string, unknown>;
  /**
   * Outside `db.transaction()`, Opentrail runs each update, delete and upsert
   * it records in a transaction of its own. It locks the rows before reading
   * them (as the statement does, on Postgres and MySQL), so the event shows that
   * statement and nothing else, and the event commits or rolls back with it.
   * Default true. `false` turns it off: the rows aren't locked, and the event
   * is written after the change. Synchronous SQLite drivers (better-sqlite3,
   * bun:sqlite, Durable Objects, Expo SQLite, sql.js) can't wait for the event
   * in a transaction: there the reads and the change share one, so nothing
   * comes between them, and the event is written right after it commits.
   * Drivers without interactive transactions (neon-http, D1) record without one.
   */
  transaction?: boolean;
}

/** What a foreign key does to its rows when the row it points at is deleted, or its key changes. */
type KeyAction = "cascade" | "set null" | "set default" | "none";

/** A foreign key that deletes or changes its rows when a row it points at goes or changes key. */
interface Reference {
  table: Table;
  /** The database name of `table`, as `tableName` gives it. */
  name: string;
  /** The foreign key's columns, with their key in the table object. */
  columns: { key: string; column: Column }[];
  /** The columns it points at, in the referenced table. */
  referenced: { key: string; column: Column }[];
  onDelete: KeyAction;
  onUpdate: KeyAction;
}

interface TableInfo {
  table: Table;
  /** The table's database name, with its schema when it has one: `users`, `crm.users`. */
  name: string;
  target: string;
  ignore: Set<string>;
  label: CaptureTableOptions["name"];
  /** Primary key columns with their key in the table object. */
  pk: { key: string; column: Column }[];
  /** Other unique column sets, which an upsert can conflict on. */
  unique: { key: string; column: Column }[][];
  /** `redact.tables` rules listed under the table name, when the target type differs from it. */
  redact: ((changes: Changes) => Promise<Changes>) | undefined;
  /** A single auto-increment primary key (MySQL) or integer primary key (SQLite). */
  autoId: boolean;
  /** False for a table that is followed only for what its foreign keys change in captured tables. */
  captured: boolean;
}

interface Scope {
  /** The unwrapped database or transaction that built the query. */
  raw: AnyDrizzle;
  inTx: boolean;
}

interface Shared {
  provider: DrizzleProvider;
  audit: Opentrail<AnyDrizzle>;
  maxRows: number;
  tables: WeakMap<Table, TableInfo | null>;
  /** The full names of the tables in the app's schema, by their name without one. */
  fullNames: Map<string, Set<string>>;
  options: WithAuditOptions;
  /** Foreign keys that change rows, by the table they point at. Undefined without a schema. */
  references: Map<string, Reference[]> | undefined;
  /** Whether a write to a table can change rows in captured tables through foreign keys, by kind and name. */
  reaches: Map<string, boolean>;
  warnedNoSchema: boolean;
  warnedNoTransaction: boolean;
}

const CAPTURED = Symbol.for("opentrail.captured");
const EXEC_METHODS = new Set(["execute", "run", "all", "get", "values"]);
const SEGMENT_PATTERN = /^[a-z][a-z0-9_]*$/;

/** `invoices` -> `invoice`, `categories` -> `category`, `lineItems` -> `line_item`. */
export function singularTarget(tableName: string): string {
  let s = tableName
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_");
  if (s.endsWith("ies") && s.length > 4) s = `${s.slice(0, -3)}y`;
  else if (/(ss|x|ch|sh)es$/.test(s)) s = s.slice(0, -2);
  else if (s.endsWith("s") && !/(ss|us|is)$/.test(s) && s.length > 1) s = s.slice(0, -1);
  if (!/^[a-z]/.test(s)) s = `t_${s}`;
  return s;
}

function tableConfig(provider: DrizzleProvider, table: Table) {
  switch (provider) {
    case "pg":
      return pgTableConfig(table as AnyDrizzle);
    case "mysql":
      return mysqlTableConfig(table as AnyDrizzle);
    case "sqlite":
      return sqliteTableConfig(table as AnyDrizzle);
  }
}

/**
 * A table's primary key and its other unique column sets, with each column's
 * key in the table object, and whether the database makes the key. `pk` is
 * empty when Opentrail can't name every column of the primary key.
 */
function keyColumns(
  shared: Shared,
  table: Table,
): { pk: { key: string; column: Column }[]; unique: { key: string; column: Column }[][]; autoId: boolean } {
  const columns = getTableColumns(table) as Record<string, Column>;
  // Composite keys come back as copies of the columns (on Postgres), so match them by name.
  const byName = new Map<string, { key: string; column: Column }>();
  for (const [key, column] of Object.entries(columns)) byName.set(column.name, { key, column });
  let pkNames = Object.values(columns)
    .filter((c) => c.primary)
    .map((c) => c.name);
  if (pkNames.length === 0) {
    const composite = tableConfig(shared.provider, table).primaryKeys[0];
    if (composite) pkNames = (composite.columns as Column[]).map((c) => c.name);
  }
  const named = pkNames.map((n) => byName.get(n)).filter((p) => p !== undefined);
  const pk = named.length === pkNames.length ? named : [];
  // Unique columns, unique indexes and unique constraints, by column name. Expression indexes are left out.
  const config = tableConfig(shared.provider, table) as AnyDrizzle;
  const uniqueNames: string[][] = [
    ...Object.values(columns)
      .filter((c) => c.isUnique && !c.primary)
      .map((c) => [c.name]),
    ...(config.indexes ?? [])
      .filter((i: AnyDrizzle) => i.config?.unique)
      .map((i: AnyDrizzle) => i.config.columns.map((c: AnyDrizzle) => (is(c, SQL) ? "" : String(c.name)))),
    ...(config.uniqueConstraints ?? []).map((u: AnyDrizzle) => u.columns.map((c: Column) => c.name)),
  ];
  const unique = uniqueNames
    .map((names) => names.map((n) => byName.get(n)))
    .filter((set): set is { key: string; column: Column }[] => set.every((c) => c !== undefined));
  const only = pk.length === 1 ? (pk[0]?.column as AnyDrizzle) : undefined;
  const autoId =
    only !== undefined &&
    ((shared.provider === "mysql" && only.autoIncrement === true) ||
      (shared.provider === "sqlite" && only.columnType === "SQLiteInteger"));
  return { pk, unique, autoId };
}

/** A table's name in the database without its schema, also through an alias. */
function shortName(table: Table): string {
  return (table as AnyDrizzle)[(Table as AnyDrizzle).Symbol.OriginalName] ?? getTableName(table);
}

/** A table's name in the database, with its schema when it has one. */
function tableName(table: Table): string {
  const schema: string | undefined = (table as AnyDrizzle)[(Table as AnyDrizzle).Symbol.Schema];
  return schema ? `${schema}.${shortName(table)}` : shortName(table);
}

/** The app's options for a table: listed by its full name, or by its short one when no other table has it. */
function optionsFor(shared: Shared, table: Table): true | CaptureTableOptions | undefined {
  const { tables } = shared.options;
  const name = tableName(table);
  const short = shortName(table);
  if (name === short || tables[name]) return tables[name];
  const known = shared.fullNames.get(short);
  return !known || (known.size === 1 && known.has(name)) ? tables[short] : undefined;
}

const quoted = (names: Iterable<string>) => [...names].map((n) => `"${n}"`).join(", ");
/** A name without its case, `_` and database schema: `lineItems` and `crm.line_items` are alike. */
const plainName = (name: string) =>
  name
    .slice(name.lastIndexOf(".") + 1)
    .replace(/_/g, "")
    .toLowerCase();

/** Checks the names in `tables` against the app's schema: one that isn't there would record nothing, in silence. */
function checkTables(shared: Shared, schema: ReadonlySet<Table>): void {
  const names = new Set([...schema].map(tableName));
  for (const key of Object.keys(shared.options.tables)) {
    if (names.has(key)) continue;
    const full = shared.fullNames.get(key);
    if (full?.size === 1) continue;
    if (full) {
      throw new OpentrailError(
        "CONFIG",
        `There is more than one table "${key}": use ${[...full].map((n) => `"${n}"`).join(" or ")}.`,
      );
    }
    const alike = [...names].filter((n) => plainName(n) === plainName(key));
    throw new OpentrailError(
      "CONFIG",
      `withAudit found no table "${key}" in your schema. ` +
        (alike.length > 0 ? `Use its name in the database: ${quoted(alike)}.` : `It has: ${quoted(names)}.`),
    );
  }
  // Its other options too: now, rather than at the first write.
  for (const table of schema) describeTable(shared, table);
}

function checkIgnore(name: string, table: Table, ignore: readonly string[]): void {
  const columns = getTableColumns(table) as Record<string, Column>;
  for (const field of ignore) {
    if (columns[field]) continue;
    const key = Object.keys(columns).find((k) => columns[k]?.name === field);
    throw new OpentrailError(
      "CONFIG",
      `Table "${name}" has no field "${field}" to ignore. ` +
        (key ? `Use its key in the Drizzle table: "${key}".` : `It has: ${quoted(Object.keys(columns))}.`),
    );
  }
}

function describeTable(shared: Shared, table: Table): TableInfo | null {
  // By the table object, not its name: an alias has columns of its own.
  const memo = shared.tables.get(table);
  if (memo !== undefined) return memo;
  const name = tableName(table);
  const opts = optionsFor(shared, table);
  if (!opts) {
    shared.tables.set(table, null);
    const meant = Object.keys(shared.options.tables).find((k) => plainName(k) === plainName(name));
    if (meant && shared.fullNames.size === 0) {
      (shared.audit.options.logger ?? console).warn(
        `[opentrail] withAudit records nothing for the table "${name}": \`tables\` has "${meant}". Tables go by their ` +
          "name in the database. Pass `schema` to withAudit and a wrong name is an error when your app starts.",
      );
    }
    return null;
  }
  const o: CaptureTableOptions = opts === true ? {} : opts;
  const target = o.target ?? singularTarget(shortName(table));
  if (!SEGMENT_PATTERN.test(target)) {
    throw new OpentrailError(
      "CONFIG",
      `Invalid target "${target}" for table "${name}". Use lower case letters, digits and _.`,
    );
  }
  const { pk, unique, autoId } = keyColumns(shared, table);
  if (pk.length === 0) {
    throw new OpentrailError("CONFIG", `Table "${name}" has no primary key, so Opentrail can't tell its rows apart.`);
  }
  checkIgnore(name, table, o.ignore ?? []);
  const info: TableInfo = {
    table,
    name,
    target,
    ignore: new Set(o.ignore ?? []),
    label: o.name,
    pk,
    unique,
    autoId,
    redact: tableNameRedactor(shared.audit.options.redact, name, target, resolveSecret(shared.audit.options.secret)),
    captured: true,
  };
  shared.tables.set(table, info);
  return info;
}

// ---------- foreign keys ----------

const MAX_DEPTH = 32;
const NOT_COUNTED = "may have changed through a foreign key; not counted";

function keysByName(table: Table): Map<string, { key: string; column: Column }> {
  const map = new Map<string, { key: string; column: Column }>();
  for (const [key, column] of Object.entries(getTableColumns(table) as Record<string, Column>)) {
    map.set(column.name, { key, column });
  }
  return map;
}

function keyAction(value: unknown): KeyAction {
  return value === "cascade" || value === "set null" || value === "set default" ? value : "none";
}

function schemaTables(schema: Record<string, unknown> | undefined): Set<Table> {
  return new Set(Object.values(schema ?? {}).filter((v): v is Table => is(v, Table)));
}

/** The foreign keys in the schema that delete or change rows, by the table they point at. */
function readReferences(provider: DrizzleProvider, tables: Set<Table>): Map<string, Reference[]> | undefined {
  if (tables.size === 0) return undefined;
  const out = new Map<string, Reference[]>();
  for (const table of tables) {
    const own = keysByName(table);
    for (const fk of (tableConfig(provider, table) as AnyDrizzle).foreignKeys ?? []) {
      const onDelete = keyAction(fk.onDelete);
      const onUpdate = keyAction(fk.onUpdate);
      if (onDelete === "none" && onUpdate === "none") continue;
      const ref = fk.reference();
      const theirs = keysByName(ref.foreignTable);
      const columns = (ref.columns as Column[]).map((c) => own.get(c.name));
      const referenced = (ref.foreignColumns as Column[]).map((c) => theirs.get(c.name));
      if (columns.some((c) => !c) || referenced.some((c) => !c)) continue;
      const parent = tableName(ref.foreignTable);
      const list = out.get(parent) ?? [];
      list.push({
        table,
        name: tableName(table),
        columns: columns as Reference["columns"],
        referenced: referenced as Reference["referenced"],
        onDelete,
        onUpdate,
      });
      out.set(parent, list);
    }
  }
  return out;
}

/**
 * What happens to the rows a foreign key points at: they are deleted, or some
 * of their columns change (any of them, when `columns` is left out).
 */
interface Change {
  kind: "update" | "delete";
  columns?: Set<string>;
}

/** What a foreign key does to its own rows when the rows it points at go through `change`, if anything. */
function stepOf(ref: Reference, change: Change): Verb | null {
  if (change.kind === "delete") {
    if (ref.onDelete === "none") return null;
    return ref.onDelete === "cascade" ? "deleted" : "updated";
  }
  if (ref.onUpdate === "none") return null;
  const { columns } = change;
  return !columns || ref.referenced.some((p) => columns.has(p.key)) ? "updated" : null;
}

/**
 * What a foreign key's own rows go through when it deletes or changes them,
 * which sets off the foreign keys that point at them in turn: `SET NULL`,
 * `SET DEFAULT` and `ON UPDATE CASCADE` change its columns.
 */
function changeBelow(ref: Reference, verb: Verb): Change {
  return verb === "deleted" ? { kind: "delete" } : { kind: "update", columns: new Set(ref.columns.map((c) => c.key)) };
}

function changeKey(name: string, change: Change): string {
  return `${change.kind}:${name}:${change.columns ? [...change.columns].sort().join(",") : "*"}`;
}

function walk(shared: Shared, name: string, change: Change, seen: Set<string>): boolean {
  const key = changeKey(name, change);
  if (seen.has(key)) return false;
  seen.add(key);
  for (const ref of shared.references?.get(name) ?? []) {
    const verb = stepOf(ref, change);
    if (!verb) continue;
    if (describeTable(shared, ref.table) || walk(shared, ref.name, changeBelow(ref, verb), seen)) return true;
  }
  return false;
}

/** Whether a change to rows of a table can change captured rows, through its foreign keys and theirs in turn. */
function reaches(shared: Shared, name: string, change: Change): boolean {
  const memo = changeKey(name, change);
  let found = shared.reaches.get(memo);
  if (found === undefined) {
    found = walk(shared, name, change, new Set());
    shared.reaches.set(memo, found);
  }
  return found;
}

/** The foreign keys a change sets off that can change captured rows. */
function following(shared: Shared, name: string, change: Change): Reference[] {
  return (shared.references?.get(name) ?? []).filter((r) => {
    const verb = stepOf(r, change);
    return verb !== null && (describeTable(shared, r.table) !== null || reaches(shared, r.name, changeBelow(r, verb)));
  });
}

/** The foreign keys a statement sets off: all of them on a delete, those on the columns it sets on an update. */
function followed(shared: Shared, name: string, kind: "update" | "delete", set?: Row): Reference[] {
  return following(shared, name, kind === "delete" ? { kind } : { kind, columns: new Set(Object.keys(set ?? {})) });
}

/** A table that isn't captured, followed only for what its foreign keys change in captured tables. */
function otherTable(shared: Shared, table: Table): TableInfo {
  const { pk, unique, autoId } = keyColumns(shared, table);
  return {
    table,
    name: tableName(table),
    target: "",
    ignore: new Set(),
    label: undefined,
    pk,
    unique,
    redact: undefined,
    autoId,
    captured: false,
  };
}

/** How Opentrail follows a write to this table: captured, followed for its foreign keys, or left alone. */
function infoFor(shared: Shared, table: Table, kind: "insert" | "update" | "delete"): TableInfo | null {
  const info = describeTable(shared, table);
  if (info) return info;
  // An insert changes other rows only as an upsert's update.
  const change: Change = kind === "delete" ? { kind } : { kind: "update" };
  return reaches(shared, tableName(table), change) ? otherTable(shared, table) : null;
}

function warnWithoutSchema(shared: Shared, info: TableInfo): void {
  if (shared.references || shared.warnedNoSchema || !info.captured) return;
  shared.warnedNoSchema = true;
  (shared.audit.options.logger ?? console).warn(
    "[opentrail] withAudit has no schema, so it can't record the rows that foreign keys delete or change in " +
      "other tables (ON DELETE CASCADE, SET NULL, ON UPDATE CASCADE). Pass `schema` to withAudit, or make " +
      "the db with drizzle(client, { schema }).",
  );
}

// ---------- values and diffs ----------

function pkValues(info: TableInfo, row: Row): unknown[] {
  return info.pk.map((p) => row[p.key]);
}

/** The target id: the key itself, or a composite key's parts joined by `:`, with `:` and `\\` escaped by `\\`. */
function pkString(values: unknown[]): string {
  const parts = values.map((v) => String(normalize(v)));
  return parts.length === 1 ? (parts[0] as string) : parts.map((p) => p.replace(/[\\:]/g, "\\$&")).join(":");
}

// ---------- reading rows ----------

function keyFilter(columns: { column: Column }[], keys: unknown[][]): SQL | undefined {
  const [first] = columns;
  if (columns.length === 1 && first) {
    return inArray(
      first.column,
      keys.map((k) => k[0]),
    );
  }
  return or(...keys.map((k) => and(...columns.map((c, i) => eq(c.column, k[i])))));
}

function pkFilter(info: TableInfo, keys: unknown[][]): SQL | undefined {
  return keyFilter(info.pk, keys);
}

/**
 * One thing a capture asks of the database: a read, which gives its rows; the
 * statement itself, which gives its result; or events to write. Captures are
 * generators of steps, so the same code runs awaited, or on a synchronous
 * driver in one synchronous transaction, with the events written after it.
 */
type Step = { read: AnyDrizzle } | { run: true } | { info: TableInfo; events: LogInput<AnyDrizzle, string>[] };

type Capture<T> = Generator<Step, T, unknown>;

const RUN: Step = { run: true };

/** Events to write, in the capture's transaction or, on a synchronous driver, right after it. */
function* emit(info: TableInfo, events: LogInput<AnyDrizzle, string>[]): Capture<void> {
  if (events.length > 0) yield { info, events };
}

type Lock = "update" | "no key update";

/**
 * The lock for rows a statement is about to change: the one the statement
 * takes itself, never more. On Postgres an update that leaves a row's keys
 * alone lets other transactions add rows that point at it. `FOR UPDATE` would
 * hold those back, and two transactions that each add a row and then update
 * its parent would deadlock. MySQL has only `FOR UPDATE`.
 */
function lockFor(
  shared: Shared,
  table: Pick<TableInfo, "pk" | "unique">,
  verb: Verb,
  changed: Iterable<string>,
  refs: Reference[] = [],
): Lock {
  if (shared.provider !== "pg" || verb === "deleted" || refs.length > 0) return "update";
  const keys = new Set([table.pk, ...table.unique].flat().map((c) => c.key));
  return [...changed].some((key) => keys.has(key)) ? "update" : "no key update";
}

interface ReadOptions {
  lock?: Lock | undefined;
  /** Gets the rows this transaction updated, not inserted, when reading an upsert's rows back on Postgres. */
  updated?: Set<Row> | undefined;
}

function* selectRows(
  shared: Shared,
  scope: Scope,
  table: Table,
  where: SQL | undefined,
  opts: ReadOptions & { limit?: number; orderBy?: unknown[] } = {},
): Capture<Row[]> {
  // Postgres puts the transaction that locked a row to update it in the new version's xmax; an inserted one has 0.
  const { updated } = opts;
  let q = (updated ? scope.raw.select({ row: table, updated: sql`xmax <> 0` }) : scope.raw.select()).from(table);
  if (where) q = q.where(where);
  if (opts.orderBy && opts.orderBy.length > 0) q = q.orderBy(...opts.orderBy);
  if (opts.limit !== undefined) q = q.limit(opts.limit);
  if (opts.lock && scope.inTx && shared.provider !== "sqlite") q = q.for(opts.lock);
  const rows = (yield { read: q }) as Row[];
  if (!updated) return rows;
  return (rows as { row: Row; updated: unknown }[]).map((found) => {
    if (found.updated === true) updated.add(found.row);
    return found.row;
  });
}

function* rowsByPk(
  shared: Shared,
  scope: Scope,
  info: TableInfo,
  keys: unknown[][],
  opts: ReadOptions = {},
): Capture<Map<string, Row>> {
  const map = new Map<string, Row>();
  if (keys.length === 0) return map;
  const rows = yield* selectRows(shared, scope, info.table, pkFilter(info, keys), opts);
  for (const row of rows) map.set(pkString(pkValues(info, row)), row);
  return map;
}

/**
 * The lock for reading back rows a statement may have changed. In MySQL's
 * REPEATABLE READ a plain read gives the transaction's snapshot, older than
 * the row Opentrail locked, when the statement had nothing to change in it. A
 * locking read gives the row as it is, and the transaction holds that lock already.
 */
function rereadLock(shared: Shared): Lock | undefined {
  return shared.provider === "mysql" ? "update" : undefined;
}

/**
 * The rows an upsert will find, locked. In MySQL's REPEATABLE READ, locking a
 * key that isn't there locks the gap around it, and two transactions that
 * hold the same gap each wait for the other to insert in it. So there it
 * reads first, and locks only the rows that are there, by primary key.
 */
function* conflictingRows(
  shared: Shared,
  scope: Scope,
  info: TableInfo,
  matches: SQL[],
  lock: Lock | undefined,
): Capture<Row[]> {
  if (matches.length === 0) return [];
  if (shared.provider !== "mysql" || !lock || !scope.inTx || info.pk.length === 0) {
    return yield* selectRows(shared, scope, info.table, or(...matches), { lock });
  }
  const found = yield* selectRows(shared, scope, info.table, or(...matches));
  const locked = yield* rowsByPk(
    shared,
    scope,
    info,
    found.map((row) => pkValues(info, row)),
    { lock },
  );
  return [...locked.values()];
}

/**
 * The row for each key the app gave, by that key's text. The database may
 * store a key in another form: Postgres writes a uuid in lower case, every
 * database stores "007" in an integer column as 7, MySQL drops the trailing
 * spaces of a CHAR. A key with no row of the same text is looked up alone, so
 * the database pairs it with its row by its own rules.
 */
function* rowsForKeys(
  shared: Shared,
  scope: Scope,
  info: TableInfo,
  keys: unknown[][],
  updated?: Set<Row>,
): Capture<Map<string, Row>> {
  const stored = yield* rowsByPk(shared, scope, info, keys, { updated });
  const map = new Map<string, Row>();
  for (const key of keys) {
    const id = pkString(key);
    if (map.has(id)) continue;
    const row =
      stored.get(id) ?? (yield* selectRows(shared, scope, info.table, pkFilter(info, [key]), { limit: 1, updated }))[0];
    if (row) map.set(id, row);
  }
  return map;
}

// ---------- events ----------

type Verb = "created" | "updated" | "deleted";

function rowEvent(info: TableInfo, verb: Verb, row: Row, changes: Changes): LogInput<AnyDrizzle, string> {
  const target: { type: string; id: string; name?: string } = { type: info.target, id: pkString(pkValues(info, row)) };
  const label = info.label?.(row);
  if (label !== undefined && label !== null && label !== "") target.name = String(label);
  return { action: `${info.target}.${verb}`, target, changes };
}

function summaryEvent(
  info: TableInfo,
  verb: Verb,
  rows: number | undefined,
  filter: string | undefined,
  reason: string,
): LogInput<AnyDrizzle, string> {
  const metadata: Record<string, unknown> = { summary: true, table: info.name, reason };
  if (rows !== undefined) metadata.rows = rows;
  if (filter !== undefined) metadata.filter = filter;
  return { action: `${info.target}.${verb}`, metadata };
}

async function writeEvents(
  shared: Shared,
  scope: Scope,
  info: TableInfo,
  events: LogInput<AnyDrizzle, string>[],
): Promise<void> {
  if (events.length === 0) return;
  if (info.redact) {
    for (const event of events) if (event.changes) event.changes = await info.redact(event.changes);
  }
  await shared.audit.logMany(events, scope.inTx ? { tx: scope.raw } : undefined);
}

/** Rows touched, read from the result of whichever driver ran the query. */
function affectedRows(result: AnyDrizzle): number | undefined {
  if (Array.isArray(result)) {
    const header = result[0];
    if (header && typeof header === "object" && typeof header.affectedRows === "number") return header.affectedRows;
    if (typeof (result as AnyDrizzle).count === "number") return (result as AnyDrizzle).count;
    return result.length;
  }
  if (!result || typeof result !== "object") return undefined;
  for (const key of ["rowCount", "affectedRows", "rowsAffected", "changes", "count", "numAffectedRows"]) {
    const v = result[key];
    if (typeof v === "number") return v;
    if (typeof v === "bigint") return Number(v);
  }
  return undefined;
}

function filterText(builder: AnyDrizzle, where: SQL | undefined): string {
  if (!where) return "all rows";
  try {
    return builder.dialect.sqlToQuery(where).sql as string;
  } catch {
    return "unknown";
  }
}

// ---------- rows foreign keys change ----------

/** A captured row a foreign key will delete or change, as Opentrail read it first. */
interface Reached {
  row: Row;
  verb: Verb;
}

interface Cascade {
  /** Captured rows a foreign key will delete or change, read before the statement, by table and key. */
  rows: Map<string, { info: TableInfo; rows: Map<string, Reached> }>;
  /** Captured tables recorded as one summary: too many rows, or rows Opentrail can't follow. */
  summed: Map<string, { info: TableInfo; verb: Verb; rows: number | undefined; reason: string }>;
}

function sum(cascade: Cascade, info: TableInfo, verb: Verb, reason: string, rows?: number): void {
  cascade.rows.delete(info.name);
  const had = cascade.summed.get(info.name);
  if (!had) {
    cascade.summed.set(info.name, { info, verb, rows, reason });
    return;
  }
  had.rows = had.rows !== undefined && rows !== undefined ? had.rows + rows : undefined;
  if (rows === undefined) had.reason = NOT_COUNTED;
}

/** Sums up every captured table below rows that Opentrail doesn't follow one by one. */
function sumBelow(shared: Shared, cascade: Cascade, name: string, change: Change, seen = new Set<string>()): void {
  const key = changeKey(name, change);
  if (seen.has(key)) return;
  seen.add(key);
  for (const ref of following(shared, name, change)) {
    const verb = stepOf(ref, change) as Verb;
    const child = describeTable(shared, ref.table);
    if (child) sum(cascade, child, verb, NOT_COUNTED);
    sumBelow(shared, cascade, ref.name, changeBelow(ref, verb), seen);
  }
}

/** For a statement summed up as a whole: each captured table its foreign keys reach, as a summary. */
function sumAll(shared: Shared, kind: "update" | "delete", refs: Reference[]): Cascade {
  const cascade: Cascade = { rows: new Map(), summed: new Map() };
  for (const ref of refs) {
    // The statement's columns picked the refs already.
    const verb = stepOf(ref, { kind });
    if (!verb) continue;
    const child = describeTable(shared, ref.table);
    if (child) sum(cascade, child, verb, NOT_COUNTED);
    sumBelow(shared, cascade, ref.name, changeBelow(ref, verb));
  }
  return cascade;
}

function distinctKeys(rows: Row[], columns: { key: string }[]): unknown[][] {
  const out = new Map<string, unknown[]>();
  for (const row of rows) {
    const key = columns.map((c) => row[c.key]);
    if (key.some((v) => v === null || v === undefined)) continue;
    out.set(stableString(normalize(key)), key);
  }
  return [...out.values()];
}

/**
 * Reads the captured rows the statement's foreign keys will delete or change,
 * level by level: the rows a foreign key deletes or changes set off the
 * foreign keys that point at them in turn, through tables that aren't
 * captured too.
 */
function* readCascade(
  shared: Shared,
  scope: Scope,
  kind: "update" | "delete",
  rows: Row[],
  refs: Reference[],
): Capture<Cascade> {
  const cascade: Cascade = { rows: new Map(), summed: new Map() };
  const followedRows = new Map<string, Set<string>>();
  // The statement's columns picked the refs already.
  let level: { rows: Row[]; refs: Reference[]; change: Change }[] = [{ rows, refs, change: { kind } }];
  for (let depth = 0; level.length > 0; depth++) {
    const next: typeof level = [];
    for (const { rows: parents, refs: those, change } of level) {
      for (const ref of those) {
        const verb = stepOf(ref, change);
        if (!verb) continue;
        const child = describeTable(shared, ref.table);
        const below = changeBelow(ref, verb);
        if (depth >= MAX_DEPTH) {
          if (child) sum(cascade, child, verb, NOT_COUNTED);
          sumBelow(shared, cascade, ref.name, below);
          continue;
        }
        const keys = distinctKeys(parents, ref.referenced);
        if (keys.length === 0) continue;
        const where = keyFilter(ref.columns, keys);
        const lock = lockFor(
          shared,
          child ?? keyColumns(shared, ref.table),
          verb,
          ref.columns.map((c) => c.key),
        );
        const found = yield* selectRows(shared, scope, ref.table, where, { limit: shared.maxRows + 1, lock });
        if (found.length > shared.maxRows) {
          if (child) {
            const [counted] = (yield { read: scope.raw.select({ n: count() }).from(ref.table).where(where) }) as {
              n: unknown;
            }[];
            sum(
              cascade,
              child,
              verb,
              `more than ${shared.maxRows} rows changed through a foreign key`,
              Number(counted?.n),
            );
          }
          sumBelow(shared, cascade, ref.name, below);
          continue;
        }
        if (child && !cascade.summed.has(child.name)) {
          const table = cascade.rows.get(child.name) ?? { info: child, rows: new Map<string, Reached>() };
          for (const row of found) {
            const id = pkString(pkValues(child, row));
            const had = table.rows.get(id);
            // A row one foreign key deletes and another changes is deleted.
            if (had?.verb !== "deleted") table.rows.set(id, { row: had?.row ?? row, verb });
          }
          cascade.rows.set(child.name, table);
        }
        // The rows it deletes or changes set off the foreign keys that point at them. Each row is followed once.
        const refsBelow = following(shared, ref.name, below);
        if (refsBelow.length === 0) continue;
        const mark = changeKey(ref.name, below);
        const seen = followedRows.get(mark) ?? new Set<string>();
        followedRows.set(mark, seen);
        const fresh = found.filter((row) => {
          const id = stableString(normalize(row));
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

/** Records the rows the foreign keys deleted or changed, read again after the statement. */
function* writeCascade(shared: Shared, scope: Scope, from: string, cascade: Cascade): Capture<void> {
  const tag = (event: LogInput<AnyDrizzle, string>) => {
    event.metadata = { ...(event.metadata ?? {}), cascadeFrom: from };
    return event;
  };
  for (const { info, rows } of cascade.rows.values()) {
    const before = [...rows.values()];
    const keysOf = (verb: Verb) => before.filter((r) => r.verb === verb).map((r) => pkValues(info, r.row));
    const after = new Map([
      ...(yield* rowsByPk(shared, scope, info, keysOf("deleted"))),
      ...(yield* rowsByPk(shared, scope, info, keysOf("updated"), { lock: rereadLock(shared) })),
    ]);
    const events: LogInput<AnyDrizzle, string>[] = [];
    let lost = 0;
    for (const { row, verb } of before) {
      const now = after.get(pkString(pkValues(info, row)));
      if (!now) {
        // Gone: deleted by a foreign key, or a change to the key it points at changed its own key too.
        if (verb === "deleted") events.push(tag(rowEvent(info, "deleted", row, diff(info.ignore, row, null))));
        else lost++;
        continue;
      }
      const changes = diff(info.ignore, row, now);
      if (Object.keys(changes).length > 0) events.push(tag(rowEvent(info, "updated", now, changes)));
    }
    if (lost > 0) {
      events.push(
        tag(summaryEvent(info, "updated", lost, undefined, "rows changed through a foreign key couldn't be read back")),
      );
    }
    yield* emit(info, events);
  }
  for (const s of cascade.summed.values()) {
    yield* emit(s.info, [tag(summaryEvent(s.info, s.verb, s.rows, undefined, s.reason))]);
  }
}

// ---------- update and delete ----------

function* captureChange(
  shared: Shared,
  scope: Scope,
  info: TableInfo,
  kind: "update" | "delete",
  builder: AnyDrizzle,
): Capture<unknown> {
  const cfg = builder.config;
  const verb: Verb = kind === "update" ? "updated" : "deleted";
  const where: SQL | undefined = cfg.where;
  warnWithoutSchema(shared, info);
  const refs = followed(shared, info.name, kind, cfg.set);
  // A statement too big or too complex to follow row by row: one summary, and one for each table its foreign keys reach.
  const sumUp = function* (reason: string): Capture<unknown> {
    const result = yield RUN;
    if (info.captured) {
      yield* emit(info, [summaryEvent(info, verb, affectedRows(result), filterText(builder, where), reason)]);
    }
    if (refs.length > 0) yield* writeCascade(shared, scope, info.name, sumAll(shared, kind, refs));
    return result;
  };
  if ((cfg.withList?.length ?? 0) > 0 || cfg.from || (cfg.joins?.length ?? 0) > 0) {
    return yield* sumUp("uses a join or a WITH clause");
  }
  const limit = Math.min(typeof cfg.limit === "number" ? cfg.limit : Number.POSITIVE_INFINITY, shared.maxRows + 1);
  const lock = lockFor(shared, info, verb, Object.keys(cfg.set ?? {}), refs);
  const before = yield* selectRows(shared, scope, info.table, where, { limit, orderBy: cfg.orderBy, lock });
  if (before.length > shared.maxRows) return yield* sumUp(`more than ${shared.maxRows} rows`);
  const cascade =
    before.length > 0 && refs.length > 0 ? yield* readCascade(shared, scope, kind, before, refs) : undefined;
  const result = yield RUN;
  const unread = unreadRows(affectedRows(result), before.length);
  /** One summary for the rows it changed but didn't read, and one for each table their foreign keys reach. */
  const sumUnread = function* (): Capture<void> {
    if (unread === 0) return;
    if (info.captured) {
      yield* emit(info, [summaryEvent(info, verb, unread, filterText(builder, where), UNREAD)]);
    }
    if (refs.length > 0) yield* writeCascade(shared, scope, info.name, sumAll(shared, kind, refs));
  };
  if (before.length === 0 || !info.captured) {
    if (cascade) yield* writeCascade(shared, scope, info.name, cascade);
    yield* sumUnread();
    return result;
  }

  const events: LogInput<AnyDrizzle, string>[] = [];
  if (kind === "delete") {
    const still = yield* rowsByPk(
      shared,
      scope,
      info,
      before.map((r) => pkValues(info, r)),
    );
    for (const row of before) {
      if (still.has(pkString(pkValues(info, row)))) continue;
      events.push(rowEvent(info, "deleted", row, diff(info.ignore, row, null)));
    }
  } else {
    const after = yield* rowsByPk(
      shared,
      scope,
      info,
      before.map((r) => pkValues(info, r)),
      { lock: rereadLock(shared) },
    );
    let missing = 0;
    for (const row of before) {
      const next = after.get(pkString(pkValues(info, row)));
      if (!next) {
        missing++;
        continue;
      }
      const changes = diff(info.ignore, row, next);
      if (Object.keys(changes).length > 0) events.push(rowEvent(info, "updated", next, changes));
    }
    if (missing > 0) {
      events.push(
        summaryEvent(info, "updated", missing, filterText(builder, where), "primary key changed or row removed"),
      );
    }
  }
  yield* emit(info, events);
  if (cascade) yield* writeCascade(shared, scope, info.name, cascade);
  yield* sumUnread();
  return result;
}

// ---------- prepared statements ----------

function placeholderValue(placeholder: Placeholder, values: Record<string, unknown>): unknown {
  if (!(placeholder.name in values)) throw new Error(`No value for placeholder "${placeholder.name}" was provided`);
  return values[placeholder.name];
}

/** A copy of a query part with each `sql.placeholder()` replaced by the value a prepared statement runs with. */
function fill(value: unknown, values: Record<string, unknown>): unknown {
  if (is(value, Placeholder)) return new Param(placeholderValue(value, values));
  if (is(value, Param) && is(value.value, Placeholder)) {
    return new Param(placeholderValue(value.value, values), value.encoder);
  }
  if (is(value, SQL)) {
    return Object.assign(Object.create(Object.getPrototypeOf(value)), value, {
      queryChunks: value.queryChunks.map((chunk) => fill(chunk, values)),
    }) as SQL;
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, values));
  return value;
}

/**
 * The builder as one run of its prepared statement sees it: a copy with its
 * placeholders filled in, which can be read from, or run on a transaction.
 */
function withValues(builder: AnyDrizzle, values: Record<string, unknown> = {}): AnyDrizzle {
  const cfg = builder.config;
  const config = { ...cfg };
  if (cfg.where) config.where = fill(cfg.where, values);
  if (is(cfg.limit, Placeholder)) config.limit = placeholderValue(cfg.limit, values);
  if (Array.isArray(cfg.values)) {
    config.values = cfg.values.map((row: Row) =>
      Object.fromEntries(Object.entries(row).map(([k, v]) => [k, fill(v, values)])),
    );
  }
  if (cfg.set && typeof cfg.set === "object") {
    config.set = Object.fromEntries(Object.entries(cfg.set as Row).map(([k, v]) => [k, fill(v, values)]));
  }
  if (cfg.onConflict) config.onConflict = fill(cfg.onConflict, values);
  return Object.assign(Object.create(Object.getPrototypeOf(builder)), builder, { config });
}

/**
 * What a prepared statement's `execute()` gives on a synchronous driver: as
 * with Drizzle's own, the write runs once it is awaited. Its `sync()` can't
 * record the write, so it throws before running anything.
 */
class AwaitedWrite extends QueryPromise<unknown> {
  private readonly start: () => Promise<unknown>;
  private readonly error: () => OpentrailError;
  private started: Promise<unknown> | undefined;

  constructor(start: () => Promise<unknown>, error: () => OpentrailError) {
    super();
    this.start = start;
    this.error = error;
  }

  override execute(): Promise<unknown> {
    this.started ??= this.start();
    return this.started;
  }

  sync(): never {
    throw this.error();
  }
}

function syncError(info: TableInfo, kind: string, method: string): OpentrailError {
  return new OpentrailError(
    "CONFIG",
    `Opentrail records writes to "${info.name}" only when the query is awaited. ` +
      `Use \`await db.${kind}(...)\` or \`await prepared.execute()\` instead of .${method}() with a synchronous SQLite driver.`,
  );
}

// ---------- insert ----------

/**
 * Fills $defaultFn primary keys now (Drizzle would do it while building the SQL), so we know the ids.
 * They go in the builder's own values, which Drizzle reads; the function returned takes them out
 * again, so the builder run a second time gets new ids, as it does without Opentrail.
 */
function fillDefaultKeys(info: TableInfo, values: Record<string, unknown>[]): () => void {
  const filled: [Record<string, unknown>, string][] = [];
  for (const row of values) {
    for (const p of info.pk) {
      const col = p.column as AnyDrizzle;
      if (row[p.key] === undefined && typeof col.defaultFn === "function") {
        const v = col.defaultFn();
        row[p.key] = is(v, SQL) ? v : new Param(v, p.column);
        filled.push([row, p.key]);
      }
    }
  }
  return () => {
    for (const [row, key] of filled) delete row[key];
  };
}

function paramValue(value: unknown): { known: boolean; value?: unknown } {
  if (is(value, Param)) {
    const v = (value as Param).value;
    return v === undefined || v === null || is(v, SQL) ? { known: false } : { known: true, value: v };
  }
  return { known: false };
}

/** Where a `returning()` puts each primary key column, when it returns all of them. */
function returningPaths(info: TableInfo, cfg: AnyDrizzle): string[][] | undefined {
  if (!Array.isArray(cfg.returning) || info.pk.length === 0) return undefined;
  const paths = info.pk.map((p) => {
    const found = (cfg.returning as { path: string[]; field: unknown }[]).find((f) => f.field === p.column);
    return found?.path;
  });
  return paths.every((p) => p !== undefined) ? paths : undefined;
}

/** Reads primary keys from the rows a `returning()` gave back, wherever the caller put them. */
function keysFromReturning(info: TableInfo, cfg: AnyDrizzle, result: unknown): unknown[][] | undefined {
  const paths = returningPaths(info, cfg);
  if (!Array.isArray(result) || !paths) return undefined;
  const keys: unknown[][] = [];
  for (const row of result) {
    const key = paths.map((path) => path.reduce<AnyDrizzle>((o, k) => o?.[k], row));
    if (key.some((v) => v === undefined || v === null)) return undefined;
    keys.push(key);
  }
  return keys;
}

/** Ids handed out by an auto-increment column, from MySQL's insertId or SQLite's lastInsertRowid. */
function keysFromAutoId(shared: Shared, count: number, result: AnyDrizzle): unknown[][] | undefined {
  const header = Array.isArray(result) ? result[0] : result;
  if (!header || typeof header !== "object") return undefined;
  if (shared.provider === "mysql") {
    // insertId is the first row's id; the next ones depend on auto_increment_increment, so trust it for one row only.
    const first = Number(header.insertId);
    if (count !== 1 || !Number.isSafeInteger(first) || first <= 0) return undefined;
    return [[first]];
  }
  if (shared.provider === "sqlite") {
    const last = Number(header.lastInsertRowid);
    if (!Number.isSafeInteger(last) || last <= 0) return undefined;
    const rows = affectedRows(header);
    if (rows !== count) return undefined;
    return Array.from({ length: count }, (_, i) => [last - count + 1 + i]);
  }
  return undefined;
}

/**
 * Filters for the rows an upsert will find or make: by primary key, by the
 * unique columns the schema declares, and by the ones the statement names as
 * its conflict target. Undefined when a row has none of them in its values.
 */
function matchesOf(
  info: TableInfo,
  cfg: AnyDrizzle,
  values: Record<string, unknown>[],
  keys: unknown[][] | undefined,
): SQL[] | undefined {
  if (info.pk.length === 0) return undefined;
  const own = keysByName(info.table);
  const targets = ((cfg[UPSERT_TARGETS] ?? []) as string[][])
    .map((names) => names.map((name) => own.get(name)))
    .filter((set): set is { key: string; column: Column }[] => set.every((c) => c !== undefined));
  const matches: SQL[] = keys ? [pkFilter(info, keys) as SQL] : [];
  let missing = false;
  for (const row of values) {
    let found = keys !== undefined;
    for (const set of [...info.unique, ...targets]) {
      const given = set.map((c) => ({ column: c.column, ...paramValue(row[c.key]) }));
      if (!given.every((g) => g.known)) continue;
      matches.push(and(...given.map((g) => eq(g.column, g.value))) as SQL);
      found = true;
    }
    if (!found) missing = true;
  }
  return missing ? undefined : matches;
}

interface Upsert {
  values: Record<string, unknown>[];
  /** The primary keys in the values, when every row has one. */
  keys: unknown[][] | undefined;
  /** Filters for the rows it will find or make. */
  matches: SQL[];
  refs: Reference[];
  run: () => Capture<unknown>;
  sumCascade: () => Capture<void>;
}

/** An insert that updates the rows it conflicts with, or leaves them alone. */
function* captureUpsert(
  shared: Shared,
  scope: Scope,
  info: TableInfo,
  cfg: AnyDrizzle,
  { values, keys, matches, refs, run, sumCascade }: Upsert,
): Capture<unknown> {
  // Without a `set` it leaves the rows it conflicts with alone (`onConflictDoNothing`, `ignore`), and locks none.
  const set: Set<string> | undefined = cfg[UPSERT_SET];
  const lock = set && lockFor(shared, info, "updated", set, refs);
  const beforeRows = yield* conflictingRows(shared, scope, info, matches, lock);
  const before = new Map(beforeRows.map((r) => [pkString(pkValues(info, r)), r]));
  const beforeKeys = beforeRows.map((r) => pkValues(info, r));
  const cascade =
    beforeRows.length > 0 && refs.length > 0
      ? yield* readCascade(shared, scope, "update", beforeRows, refs)
      : undefined;
  const result = yield* run();
  const affected = affectedRows(result);

  // Read the rows it wrote: those RETURNING names, or those at the new keys, or those the unique columns find.
  // On Postgres each says whether this transaction updated it, for a row another one added after the first read.
  const updated = set && scope.inTx && shared.provider === "pg" ? new Set<Row>() : undefined;
  const returnedKeys = keysFromReturning(info, cfg, result);
  const after = new Map<string, Row>();
  if (returnedKeys || keys) {
    const touched = returnedKeys ?? [...(keys ?? []), ...beforeKeys];
    for (const [id, row] of yield* rowsForKeys(shared, scope, info, touched, updated)) after.set(id, row);
  } else {
    const found = yield* selectRows(shared, scope, info.table, or(...matches), { updated });
    for (const row of found) after.set(pkString(pkValues(info, row)), row);
    // Rows whose unique column the update changed.
    const moved = beforeKeys.filter((key) => !after.has(pkString(key)));
    for (const [id, row] of yield* rowsByPk(shared, scope, info, moved)) after.set(id, row);
  }
  const reread = rereadLock(shared);
  if (reread && set && scope.inTx) {
    const now = yield* rowsByPk(shared, scope, info, beforeKeys, { lock: reread });
    for (const [id, row] of after) after.set(id, now.get(pkString(pkValues(info, row))) ?? row);
  }

  const events: LogInput<AnyDrizzle, string>[] = [];
  const newKeys = keys && new Set(keys.map(pkString));
  const seen = new Set<string>();
  const created: Row[] = [];
  let unseen = 0;
  for (const [id, row] of after) {
    // By the key as stored: a given "007" and the row 7 found before are the same row.
    const storedId = pkString(pkValues(info, row));
    if (seen.has(storedId)) continue;
    seen.add(storedId);
    const b = before.get(storedId);
    if (b) {
      const changes = set ? diff(info.ignore, b, row) : {};
      if (Object.keys(changes).length > 0) events.push(rowEvent(info, "updated", row, changes));
    } else if (updated?.has(row) || (newKeys && !newKeys.has(id))) {
      unseen++;
      events.push(unreadUpdate(info, row));
    } else created.push(row);
  }

  if (set) {
    const added = addedMeanwhile(shared, affected, values.length, created.length);
    if (added > 0 && added === created.length) events.push(...created.map((row) => unreadUpdate(info, row)));
    else {
      events.push(...created.map((row) => createdEvent(info, row)));
      // Some of those were there already, and the database doesn't say which.
      if (added > 0) events.push(summaryEvent(info, "updated", added, undefined, UNREAD));
    }
    unseen += added;
    // Rows neither created nor found conflicted on something Opentrail can't see, such as a unique index
    // the Drizzle schema doesn't declare.
    const lost = returnedKeys ? 0 : values.length - (created.length - added) - beforeRows.length - unseen;
    if (lost > 0 && affected !== 0) {
      unseen += lost;
      events.push(summaryEvent(info, "updated", lost, undefined, "upserted rows not identified"));
    }
  } else {
    // It wrote only new rows. When that is fewer than the new ones found, another transaction added some.
    const wrote = returnedKeys ? created.length : (affected ?? created.length);
    if (wrote === created.length) events.push(...created.map((row) => createdEvent(info, row)));
    else if (wrote > 0) events.push(summaryEvent(info, "created", wrote, undefined, "inserted rows not identified"));
  }
  if (info.captured) yield* emit(info, events);
  if (cascade) yield* writeCascade(shared, scope, info.name, cascade);
  // Rows it updated that Opentrail didn't read first may have changed others through foreign keys too.
  if (unseen > 0) yield* sumCascade();
  return result;
}

function createdEvent(info: TableInfo, row: Row): LogInput<AnyDrizzle, string> {
  return rowEvent(info, "created", row, diff(info.ignore, null, row));
}

/** An upsert's update of a row Opentrail didn't read first: the event names the row, without what changed. */
function unreadUpdate(info: TableInfo, row: Row): LogInput<AnyDrizzle, string> {
  const { action, target } = rowEvent(info, "updated", row, {});
  const reason =
    "old values not read: another transaction added the row meanwhile, or the upsert found it by a unique key " +
    "that isn't in the Drizzle schema";
  return { action, target, metadata: { table: info.name, reason } } as LogInput<AnyDrizzle, string>;
}

/**
 * How many of the rows an upsert seems to have created it updated instead:
 * another transaction added them after Opentrail looked. MySQL counts 1 for a
 * row it inserts and 2 for one it updates, so a higher count than that says so.
 */
function addedMeanwhile(shared: Shared, affected: number | undefined, given: number, created: number): number {
  if (shared.provider !== "mysql" || affected === undefined) return 0;
  return Math.min(created, Math.max(0, affected - (created + 2 * (given - created))));
}

function* captureInsert(shared: Shared, scope: Scope, info: TableInfo, builder: AnyDrizzle): Capture<unknown> {
  const cfg = builder.config;
  // Takes out the ids fillDefaultKeys put in, once the insert has run.
  let restore = () => {};
  const run = function* (): Capture<unknown> {
    try {
      return yield RUN;
    } finally {
      restore();
    }
  };
  if (cfg[UPSERT_SET]) warnWithoutSchema(shared, info);
  const refs = upsertRefs(shared, info, cfg);
  // A table that isn't captured is followed only for what an upsert's update changes through foreign keys.
  if (!info.captured && refs.length === 0) return yield RUN;
  /** The rows the upsert may have changed through foreign keys, summed up, when it changed rows Opentrail didn't read. */
  const sumCascade = function* (): Capture<void> {
    if (refs.length > 0) yield* writeCascade(shared, scope, info.name, sumAll(shared, "update", refs));
  };
  const values: Record<string, unknown>[] | undefined = Array.isArray(cfg.values) ? cfg.values : undefined;
  const summary = function* (reason: string, count?: number): Capture<unknown> {
    const result = yield* run();
    // MySQL counts a row an upsert updates twice; the other counts are the rows it wrote.
    const changed = affectedRows(result);
    const rows = shared.provider === "mysql" && cfg[UPSERT_SET] ? count : (changed ?? count);
    if (info.captured && changed !== 0) yield* emit(info, [summaryEvent(info, "created", rows, undefined, reason)]);
    yield* sumCascade();
    return result;
  };
  if (!values || cfg.select || (cfg.withList?.length ?? 0) > 0)
    return yield* summary("insert from a select or a WITH clause");
  if (values.length > shared.maxRows) return yield* summary(`more than ${shared.maxRows} rows`, values.length);

  restore = fillDefaultKeys(info, values);
  const given = values.map((row) => info.pk.map((p) => paramValue(row[p.key])));
  const allKnown = given.every((k) => k.every((v) => v.known));
  // A table that isn't captured may have no primary key Opentrail can name.
  const keys = allKnown && info.pk.length > 0 ? given.map((k) => k.map((v) => v.value)) : undefined;
  if (isUpsert(shared, cfg)) {
    const matches = matchesOf(info, cfg, values, keys);
    if (!matches && !returningPaths(info, cfg)) {
      return yield* summary("upsert without a primary key or unique column in its values");
    }
    return yield* captureUpsert(shared, scope, info, cfg, {
      values,
      keys,
      matches: matches ?? [],
      refs,
      run,
      sumCascade,
    });
  }

  if (!info.captured) return yield* run();
  const result = yield* run();
  const noneGiven = given.every((k) => k.every((v) => !v.known));
  const found =
    keys ??
    keysFromReturning(info, cfg, result) ??
    (info.autoId && noneGiven ? keysFromAutoId(shared, values.length, result) : undefined);
  if (!found) {
    (shared.audit.options.logger ?? console).warn(
      `[opentrail] Couldn't tell which rows were inserted into "${info.name}", so only a summary event was recorded. ` +
        "Add .returning() or set the primary key in the values to record each row.",
    );
    yield* emit(info, [
      summaryEvent(info, "created", affectedRows(result) ?? values.length, undefined, "inserted rows not identified"),
    ]);
    return result;
  }
  const after = yield* rowsForKeys(shared, scope, info, found);
  const events: LogInput<AnyDrizzle, string>[] = [];
  let missing = 0;
  for (const key of found) {
    const row = after.get(pkString(key));
    if (row) events.push(rowEvent(info, "created", row, diff(info.ignore, null, row)));
    else missing++;
  }
  if (missing > 0) {
    // Inserted, but not readable back, for example behind row-level security: never drop them silently.
    (shared.audit.options.logger ?? console).warn(
      `[opentrail] ${missing} row(s) inserted into "${info.name}" couldn't be read back, so a summary event was recorded for them.`,
    );
    events.push(summaryEvent(info, "created", missing, undefined, "inserted rows not read back"));
  }
  yield* emit(info, events);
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

// ---------- a transaction of its own ----------

const UPSERTS = new Set<string | symbol>(["onConflictDoUpdate", "onConflictDoNothing", "onDuplicateKeyUpdate"]);

/** The columns an upsert's update sets, kept on its config: Drizzle keeps only the SQL it builds from them. */
const UPSERT_SET = Symbol("opentrail.upsertSet");
/** The names of the columns each conflict target has, kept the same way. */
const UPSERT_TARGETS = Symbol("opentrail.upsertTargets");

function noteUpsert(builder: AnyDrizzle, config: unknown): void {
  const cfg = builder?.config;
  const { set, target } = (config ?? {}) as { set?: unknown; target?: unknown };
  if (!cfg) return;
  const columns = (Array.isArray(target) ? target : [target]).filter((c): c is Column => is(c, Column));
  if (columns.length > 0) cfg[UPSERT_TARGETS] = [...(cfg[UPSERT_TARGETS] ?? []), columns.map((c) => c.name)];
  noteUpsertSet(cfg, set);
}

function noteUpsertSet(cfg: AnyDrizzle, set: unknown): void {
  if (!set || typeof set !== "object") return;
  const columns: Set<string> = cfg[UPSERT_SET] ?? new Set();
  for (const key of Object.keys(set)) columns.add(key);
  cfg[UPSERT_SET] = columns;
}

/** The foreign keys an upsert's update sets off: those that point at the columns it sets. */
function upsertRefs(shared: Shared, info: TableInfo, cfg: AnyDrizzle): Reference[] {
  const set: Set<string> | undefined = cfg?.[UPSERT_SET];
  return set ? following(shared, info.name, { kind: "update", columns: set }) : [];
}

/** Whether an insert is an upsert, which reads the rows it may update first. */
function isUpsert(shared: Shared, cfg: AnyDrizzle): boolean {
  if (shared.provider === "mysql") return Boolean(cfg.onConflict) || Boolean(cfg.ignore);
  return Array.isArray(cfg.onConflict) ? cfg.onConflict.length > 0 : Boolean(cfg.onConflict);
}

/**
 * Whether Opentrail runs this statement in a transaction of its own: an
 * update, delete or upsert outside `db.transaction()`, on a driver whose
 * transactions can wait for the reads and the event.
 */
function ownsTransaction(
  shared: Shared,
  scope: Scope,
  kind: "insert" | "update" | "delete",
  target: AnyDrizzle,
): boolean {
  if (scope.inTx || shared.options.transaction === false) return false;
  if (scope.raw.resultKind === "sync" || typeof scope.raw.transaction !== "function") return false;
  return kind !== "insert" || isUpsert(shared, target.config ?? {});
}

/** The same query builder, on `tx`: Drizzle binds a builder to the session it was made on. */
function onSession(builder: AnyDrizzle, tx: AnyDrizzle): AnyDrizzle {
  return Object.assign(Object.create(Object.getPrototypeOf(builder)), builder, { session: tx.session });
}

/**
 * Runs a builder moved onto a transaction, as `method` would: awaited,
 * `execute`, or SQLite's `run`, `all`, `get` and `values`. Those are arrow
 * functions bound to the original builder, so they would run outside the
 * transaction; this prepares the moved one instead, which is all they do.
 */
function runMoved(shared: Shared, moved: AnyDrizzle, method: string): unknown {
  const prepared = typeof moved._prepare === "function" ? moved._prepare() : moved.prepare();
  if (shared.provider === "sqlite") {
    const run = method === "then" || method === "execute" ? (moved.config.returning ? "all" : "run") : method;
    return prepared[run]();
  }
  return prepared.execute(undefined, moved.authToken);
}

/** Runs a capture awaited: each read and the statement in turn, and the events in its scope's transaction, if any. */
async function runAwaited<T>(
  shared: Shared,
  scope: Scope,
  steps: Capture<T>,
  statement: () => Promise<unknown>,
): Promise<T> {
  let next = steps.next();
  while (!next.done) {
    const step = next.value;
    let value: unknown;
    try {
      if ("read" in step) value = await step.read;
      else if ("run" in step) value = await statement();
      else await writeEvents(shared, scope, step.info, step.events);
    } catch (error) {
      next = steps.throw(error);
      continue;
    }
    next = steps.next(value);
  }
  return next.value;
}

/**
 * Whether a statement's reads and the statement run in one synchronous
 * transaction: on a synchronous SQLite driver (better-sqlite3, bun:sqlite,
 * Durable Objects, Expo SQLite, sql.js) outside the app's transaction,
 * unless `transaction: false`.
 */
function locksSynchronously(shared: Shared, scope: Scope): boolean {
  return (
    scope.raw.resultKind === "sync" &&
    !scope.inTx &&
    shared.options.transaction !== false &&
    typeof scope.raw.transaction === "function"
  );
}

/**
 * Runs a capture on a synchronous SQLite driver, whose transactions can't wait
 * for anything: the reads, the statement and the reads after it in one
 * immediate transaction, so no other write comes between them, then the
 * events, right after it commits.
 */
async function runInSyncTransaction<T>(
  shared: Shared,
  scope: Scope,
  steps: (tx: Scope) => Capture<T>,
  statement: (tx: AnyDrizzle) => unknown,
): Promise<T> {
  const writes: { info: TableInfo; events: LogInput<AnyDrizzle, string>[] }[] = [];
  const value = scope.raw.transaction(
    (tx: AnyDrizzle) => {
      const capture = steps({ raw: tx, inTx: true });
      let next = capture.next();
      while (!next.done) {
        const step = next.value;
        let result: unknown;
        try {
          if ("read" in step) result = step.read.all();
          else if ("run" in step) result = statement(tx);
          else writes.push(step);
        } catch (error) {
          next = capture.throw(error);
          continue;
        }
        next = capture.next(result);
      }
      return next.value;
    },
    { behavior: "immediate" },
  ) as T;
  for (const { info, events } of writes) await writeEvents(shared, scope, info, events);
  return value;
}

/**
 * Whether an error says the driver has no transactions, as Drizzle's HTTP and
 * proxy drivers and D1 do: "No transactions support in neon-http driver". A
 * busy pool or a lost connection says something else. The message of a
 * failed query holds its SQL, so its cause is read instead.
 */
function hasNoTransactions(error: unknown): boolean {
  const { query, cause } = (error ?? {}) as { query?: unknown; cause?: unknown };
  const reason = query !== undefined && cause !== undefined ? cause : error;
  return /transaction/i.test(String((reason as { message?: unknown } | null)?.message ?? ""));
}

/**
 * Runs `fn` in a transaction of its own. A driver without interactive
 * transactions says so before `fn` starts: then `fallback` runs, with one
 * warning. Any other error is thrown, and nothing was changed.
 */
async function inOwnTransaction<T>(
  shared: Shared,
  scope: Scope,
  fn: (tx: AnyDrizzle) => Promise<T>,
  fallback: () => Promise<T>,
): Promise<T> {
  let started = false;
  try {
    return await scope.raw.transaction(
      (tx: AnyDrizzle) => {
        started = true;
        return fn(tx);
      },
      // MySQL's REPEATABLE READ would read a snapshot from before the lock.
      shared.provider === "mysql" ? { isolationLevel: "read committed" } : undefined,
    );
  } catch (error) {
    if (started || !hasNoTransactions(error)) throw error;
    if (!shared.warnedNoTransaction) {
      shared.warnedNoTransaction = true;
      (shared.audit.options.logger ?? console).warn(
        "[opentrail] This Drizzle driver has no transactions withAudit can open, so it records updates and deletes " +
          "without locking their rows, and writes their events after the change. Pass transaction: false to " +
          "withAudit to stop it trying.",
        error,
      );
    }
    return fallback();
  }
}

// ---------- proxies ----------

function isDrizzleObject(value: unknown): value is object {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AnyDrizzle).constructor === "function" &&
    entityKind in (value as AnyDrizzle).constructor
  );
}

function wrapBuilder(
  shared: Shared,
  scope: Scope,
  info: TableInfo,
  kind: "insert" | "update" | "delete",
  builder: object,
): object {
  /**
   * Whether Opentrail records this statement. An insert into a table it
   * doesn't capture is recorded only as an upsert whose update sets off
   * foreign keys that change captured rows; any other runs as it is.
   */
  const records = (target: AnyDrizzle) =>
    info.captured || kind !== "insert" || upsertRefs(shared, info, target.config).length > 0;
  const steps = (s: Scope, target: AnyDrizzle) =>
    kind === "insert" ? captureInsert(shared, s, info, target) : captureChange(shared, s, info, kind, target);
  /**
   * Records the statement `target` that `run` executes. In a transaction of
   * its own, the builder runs on that transaction instead, by `method`:
   * awaited (`then`), or `execute`, `all`... with no arguments, its
   * placeholders filled.
   */
  const capture = (target: AnyDrizzle, run: () => unknown, method = "then"): Promise<unknown> => {
    const go = () => Promise.resolve(run());
    if (!records(target)) return go();
    if (locksSynchronously(shared, scope)) {
      return runInSyncTransaction(
        shared,
        scope,
        (tx) => steps(tx, target),
        (tx) => runMoved(shared, onSession(target, tx), method),
      );
    }
    const awaited = (s: Scope, t: AnyDrizzle, statement: () => Promise<unknown>) =>
      runAwaited(shared, s, steps(s, t), statement);
    if (!ownsTransaction(shared, scope, kind, target)) return awaited(scope, target, go);
    return inOwnTransaction(
      shared,
      scope,
      (tx) => {
        const moved = onSession(target, tx);
        return awaited({ raw: tx, inTx: true }, moved, () => Promise.resolve(runMoved(shared, moved, method)));
      },
      () => awaited(scope, target, go),
    );
  };
  const proxy: object = new Proxy(builder, {
    get(target: AnyDrizzle, prop, receiver) {
      if (prop === CAPTURED) return records(target);
      const value = Reflect.get(target, prop, target);
      const built = typeof target === "object" && "config" in target;
      if (built && typeof value === "function") {
        // Another query asks for this one's SQL, to run it as a part of itself: db.$with("x").as(write), or sql`${write}`.
        if (prop === "getSQL" && records(target)) {
          return () => {
            throw new OpentrailError(
              "CONFIG",
              `A change to "${info.name}" inside another query, such as db.$with(), can't be recorded. ` +
                "Run it on its own, with the other query in the same db.transaction().",
            );
          };
        }
        if (prop === "then") {
          return (onFulfilled?: AnyDrizzle, onRejected?: AnyDrizzle) =>
            capture(target, () => new Promise((resolve, reject) => value.call(target, resolve, reject))).then(
              onFulfilled,
              onRejected,
            );
        }
        if (prop === "catch") return (onRejected?: AnyDrizzle) => (receiver as AnyDrizzle).then(undefined, onRejected);
        if (prop === "finally") {
          return (onFinally?: () => void) =>
            (receiver as AnyDrizzle).then(
              (v: unknown) => {
                onFinally?.();
                return v;
              },
              (e: unknown) => {
                onFinally?.();
                throw e;
              },
            );
        }
        if (typeof prop === "string" && EXEC_METHODS.has(prop)) {
          return (...args: unknown[]) => {
            if (!records(target)) return value.apply(target, args);
            if (prop !== "execute" && scope.raw.resultKind === "sync") throw syncError(info, kind, prop);
            return capture(target, () => value.apply(target, args), prop);
          };
        }
        if (prop === "prepare") {
          return (...args: unknown[]) => {
            // Drizzle builds the SQL now, so default keys are filled first: the statement and its events share them.
            if (kind === "insert" && records(target) && Array.isArray(target.config.values)) {
              fillDefaultKeys(info, target.config.values);
            }
            const prepared = value.apply(target, args) as object;
            // Each run reads the rows with the placeholder values it was given.
            return new Proxy(prepared, {
              get(p: AnyDrizzle, method) {
                const run = Reflect.get(p, method, p);
                if (typeof run !== "function") return run;
                if (typeof method !== "string" || !EXEC_METHODS.has(method)) return run.bind(p);
                return (values?: Record<string, unknown>, ...rest: unknown[]) => {
                  if (!records(target)) return run.call(p, values, ...rest);
                  if (method !== "execute" && scope.raw.resultKind === "sync") throw syncError(info, kind, method);
                  const go = () => capture(withValues(target, values), () => run.call(p, values, ...rest), method);
                  if (scope.raw.resultKind !== "sync") return go();
                  return new AwaitedWrite(go, () => syncError(info, kind, "execute().sync"));
                };
              },
            });
          };
        }
      }
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          const out = value.apply(target, args);
          if (kind === "insert" && UPSERTS.has(prop)) noteUpsert(out, args[0]);
          if (out === target) return proxy;
          return isDrizzleObject(out) ? wrapBuilder(shared, scope, info, kind, out) : out;
        };
      }
      return value;
    },
  });
  return proxy;
}

/** Wraps anything that can start insert, update and delete queries: a db, a transaction, or `db.with(...)`. */
function wrapSource<T extends object>(shared: Shared, raw: T, inTx: boolean): T {
  const scope: Scope = { raw: primaryOf(raw), inTx };
  return new Proxy(raw, {
    get(target: AnyDrizzle, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === "$primary" && value) return wrapSource(shared, value, inTx);
      if (typeof value !== "function") return value;
      if (prop === "insert" || prop === "update" || prop === "delete") {
        return (table: Table, ...rest: unknown[]) => {
          const builder = value.call(target, table, ...rest);
          const info = infoFor(shared, table, prop);
          return info ? wrapBuilder(shared, scope, info, prop, builder) : builder;
        };
      }
      if (prop === "transaction") {
        return (fn: (tx: AnyDrizzle, ...a: unknown[]) => unknown, ...rest: unknown[]) =>
          value.call(target, (tx: AnyDrizzle, ...a: unknown[]) => fn(wrapSource(shared, tx, true), ...a), ...rest);
      }
      if (prop === "with" || prop === "$with") {
        return (...args: unknown[]) => {
          const out = value.apply(target, args);
          return prop === "with" && isDrizzleObject(out) ? wrapWith(shared, out, scope) : out;
        };
      }
      if (prop === "batch") {
        return (queries: unknown[], ...rest: unknown[]) => {
          if (Array.isArray(queries) && queries.some((q) => (q as AnyDrizzle)?.[CAPTURED] === true)) {
            throw new OpentrailError(
              "CONFIG",
              "db.batch() can't record changes to captured tables yet. Run those writes with await, or inside db.transaction().",
            );
          }
          return value.call(target, queries, ...rest);
        };
      }
      return value.bind(target);
    },
  }) as T;
}

/** `db.with(cte)` returns a small builder holder; its writes are captured like the db's own. */
function wrapWith(shared: Shared, holder: object, scope: Scope): object {
  return new Proxy(holder, {
    get(target: AnyDrizzle, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop === "insert" || prop === "update" || prop === "delete") {
        return (table: Table, ...rest: unknown[]) => {
          const builder = value.call(target, table, ...rest);
          const info = infoFor(shared, table, prop);
          return info ? wrapBuilder(shared, scope, info, prop, builder) : builder;
        };
      }
      return value.bind(target);
    },
  });
}

/**
 * Records create, update and delete on the listed tables, with before and
 * after values. Drizzle has no hooks, so this wraps the db object.
 *
 * ```ts
 * export const db = withAudit(drizzle(pool, { schema }), audit, {
 *   tables: { invoices: { ignore: ["updatedAt"] }, products: true },
 * });
 * ```
 *
 * For updates and deletes Opentrail first reads the affected rows with the same
 * filter, and afterwards reads them again by primary key. Both reads, the
 * change and the event share a transaction, so they commit or roll back
 * together: the app's `db.transaction()`, or outside one, a transaction
 * Opentrail opens (see `transaction`). On Postgres and MySQL the rows are
 * locked as they are read, as the statement itself locks them.
 *
 * Prepared statements are recorded too: each run reads the rows with the
 * placeholder values it was given.
 *
 * With the schema, rows that foreign keys delete or change in captured
 * tables (`ON DELETE CASCADE`, `SET NULL`, `ON UPDATE CASCADE`) are recorded
 * as well, with `metadata.cascadeFrom` naming the table the statement was on.
 *
 * Not recorded: raw SQL (`db.execute`), migrations and changes made outside
 * the app. A captured write in `db.batch()`, or inside another query
 * (`db.$with()`), throws.
 */
export function withAudit<TDb extends object>(db: TDb, audit: Opentrail<AnyDrizzle>, options: WithAuditOptions): TDb {
  const maxRows = options.maxRows ?? 100;
  if (!Number.isInteger(maxRows) || maxRows < 1) {
    throw new OpentrailError("CONFIG", "maxRows must be a whole number of at least 1.");
  }
  if (!options.tables || Object.keys(options.tables).length === 0) {
    throw new OpentrailError("CONFIG", "withAudit needs at least one table in `tables`.");
  }
  const provider = detectProvider(db);
  const tables = schemaTables(options.schema ?? (db as AnyDrizzle)._?.fullSchema);
  const fullNames = new Map<string, Set<string>>();
  for (const table of tables) {
    const short = shortName(table);
    fullNames.set(short, (fullNames.get(short) ?? new Set()).add(tableName(table)));
  }
  const shared: Shared = {
    provider,
    audit,
    maxRows,
    tables: new WeakMap(),
    fullNames,
    options,
    references: readReferences(provider, tables),
    reaches: new Map(),
    warnedNoSchema: false,
    warnedNoTransaction: false,
  };
  if (tables.size > 0) checkTables(shared, tables);
  if ((db as AnyDrizzle).resultKind === "sync" && options.transaction !== false) {
    (audit.options.logger ?? console).warn(
      "[opentrail] This SQLite driver runs statements synchronously, so its transactions can't wait for an event " +
        "write. withAudit reads the rows, makes each change and reads them again in one transaction, so no other " +
        "write comes between them, and writes the event right after it commits. If that write fails, the change stays and " +
        "onError decides what happens. libSQL writes the change and its event in one transaction.",
    );
  }
  // A transaction the app opened and wrapped afterwards: its events go in it, as in auditedDb.transaction(),
  // so they roll back with it. Written on another connection, they would outlive a rollback, or wait for
  // a lock the transaction holds on a database with one connection.
  return wrapSource(shared, db, isDrizzleTransaction(db));
}

function isDrizzleTransaction(db: unknown): boolean {
  return is(db, PgTransaction) || is(db, MySqlTransaction) || is(db, SQLiteTransaction);
}
