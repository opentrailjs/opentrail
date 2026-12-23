/**
 * Reads what Opentrail needs about a model from the Prisma schema text: which
 * fields identify a row. Prisma's client no longer carries primary keys in
 * its runtime data model, but it keeps the schema it was generated from.
 */

export interface ModelKeys {
  /** Fields that identify a row: the `@id`, the `@@id`, or failing those the first unique field(s). */
  id: string[];
  /** The table name from `@@map`, or the model name. */
  table: string;
}

function stripComments(source: string): string {
  // Drops `//` and `///` comments, leaving strings alone.
  return source
    .split("\n")
    .map((line) => {
      let inString = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === "\\") {
          i++;
          continue;
        }
        if (ch === '"') inString = !inString;
        else if (!inString && ch === "/" && line[i + 1] === "/") return line.slice(0, i);
      }
      return line;
    })
    .join("\n");
}

function modelBody(source: string, name: string, block = "model"): string | undefined {
  const re = new RegExp(`(^|\\n)\\s*${block}\\s+${name}\\s*\\{`);
  const match = re.exec(source);
  if (!match) return undefined;
  let depth = 1;
  const start = match.index + match[0].length;
  for (let i = start; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(start, i);
  }
  return undefined;
}

/**
 * The field list of each block attribute of a kind: `@@id([a, b])`, or
 * `@@id(name: "x", fields: [a, b])` with the arguments in any order. A
 * field's own arguments, `a(length: 100, sort: Desc)`, are left out.
 */
function blockFields(body: string, attribute: string): string[][] {
  const re = new RegExp(`@@${attribute}\\s*\\((?:[^"[)]|"(?:[^"\\\\]|\\\\.)*")*\\[([^\\]]*)\\]`, "g");
  return [...body.matchAll(re)]
    .map((match) =>
      (match[1] as string)
        .replace(/\([^)]*\)/g, "")
        .split(",")
        .map((f) => f.trim())
        .filter(Boolean),
    )
    .filter((fields) => fields.length > 0);
}

/** Fields with a field attribute such as `@id` or `@unique`. */
function fieldsWith(body: string, attribute: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`@${attribute}(?![A-Za-z0-9_])`);
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("@@")) continue;
    const name = /^([A-Za-z_][A-Za-z0-9_]*)\s/.exec(trimmed)?.[1];
    // `@@id` never matches here: block attributes start the line and were skipped.
    if (name && re.test(trimmed)) out.push(name);
  }
  return out;
}

/** The names of the schema's models. */
export function modelNames(schema: string): string[] {
  return [...stripComments(schema).matchAll(/^\s*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/gm)].map((m) => m[1] as string);
}

/** Finds the identifying fields and table name of a model, or `undefined` if the model isn't in the schema. */
export function readModelKeys(schema: string, model: string): ModelKeys | undefined {
  const source = stripComments(schema);
  const body = modelBody(source, model);
  if (body === undefined) return undefined;
  const table = /@@map\s*\(\s*(?:name\s*:\s*)?"([^"]+)"/.exec(body)?.[1] ?? model;
  const single = fieldsWith(body, "id");
  let id: string[] = [];
  if (single.length === 1) id = single;
  else id = blockFields(body, "id")[0] ?? [];
  if (id.length === 0) {
    const unique = fieldsWith(body, "unique");
    id = unique.length > 0 ? [unique[0] as string] : (blockFields(body, "unique")[0] ?? []);
  }
  return { id, table };
}

/** Every field in a key of the model: its `@id`, `@unique`, `@@id` and `@@unique` fields. */
export function readKeyFields(schema: string, model: string): Set<string> {
  const body = modelBody(stripComments(schema), model) ?? "";
  return new Set([
    ...fieldsWith(body, "id"),
    ...fieldsWith(body, "unique"),
    ...blockFields(body, "id").flat(),
    ...blockFields(body, "unique").flat(),
  ]);
}

/** The name the database stores for each value of every enum, by enum and value: its `@map`, or the value itself. */
export function readEnumValues(schema: string): Map<string, Map<string, string>> {
  const source = stripComments(schema);
  const out = new Map<string, Map<string, string>>();
  for (const match of source.matchAll(/(?:^|\n)\s*enum\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g)) {
    const name = match[1] as string;
    const values = new Map<string, string>();
    for (const line of (modelBody(source, name, "enum") ?? "").split("\n")) {
      const value = /^\s*([A-Za-z_][A-Za-z0-9_-]*)(?:\s+@map\(\s*(?:name\s*:\s*)?"((?:[^"\\]|\\.)*)"\s*\))?/.exec(line);
      if (value?.[1]) values.set(value[1], value[2]?.replace(/\\(.)/g, "$1") ?? value[1]);
    }
    out.set(name, values);
  }
  return out;
}

/** What a foreign key does to its rows when the row it points at is deleted, or its key changes. */
export type KeyAction = "cascade" | "set null" | "set default" | "none";

/** A foreign key, from a relation field with `fields` and `references`. */
export interface Relation {
  /** The model holding the foreign key, and its fields. */
  model: string;
  fields: string[];
  /** The model it points at, and the fields there. */
  references: string;
  to: string[];
  onDelete: KeyAction;
  onUpdate: KeyAction;
}

function action(value: string | undefined, fallback: KeyAction): KeyAction {
  if (value === undefined) return fallback;
  if (value === "Cascade") return "cascade";
  if (value === "SetNull") return "set null";
  if (value === "SetDefault") return "set default";
  return "none";
}

function list(body: string, name: string): string[] {
  const match = new RegExp(`${name}\\s*:\\s*\\[([^\\]]*)\\]`).exec(body);
  return (match?.[1] ?? "")
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean);
}

/**
 * Every foreign key in the schema. An action left out gets Prisma's default:
 * `onDelete` is `Restrict` for a required relation and `SetNull` for an
 * optional one, and `onUpdate` is `Cascade`.
 */
export function readRelations(schema: string): Relation[] {
  const source = stripComments(schema);
  const out: Relation[] = [];
  for (const match of source.matchAll(/(?:^|\n)\s*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g)) {
    const model = match[1] as string;
    const body = modelBody(source, model) ?? "";
    for (const line of body.split("\n")) {
      const field = /^\s*[A-Za-z_][A-Za-z0-9_]*\s+([A-Za-z_][A-Za-z0-9_]*)(\?)?\s.*@relation\s*\((.*)\)/.exec(line);
      if (!field) continue;
      const [, references, optional, args = ""] = field;
      const fields = list(args, "fields");
      const to = list(args, "references");
      if (fields.length === 0 || fields.length !== to.length) continue;
      out.push({
        model,
        fields,
        references: references as string,
        to,
        onDelete: action(/onDelete\s*:\s*(\w+)/.exec(args)?.[1], optional ? "set null" : "none"),
        onUpdate: action(/onUpdate\s*:\s*(\w+)/.exec(args)?.[1], "cascade"),
      });
    }
  }
  return out;
}

/** A relation field: the model it reaches, whether it holds a list, and the relation's name, if it has one. */
export interface RelationField {
  model: string;
  list: boolean;
  name: string | undefined;
}

/** Every relation field of every model, by model and field name. */
export function readRelationFields(schema: string): Map<string, Map<string, RelationField>> {
  const source = stripComments(schema);
  const models = [...source.matchAll(/(?:^|\n)\s*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g)].map((m) => m[1] as string);
  const known = new Set(models);
  const out = new Map<string, Map<string, RelationField>>();
  for (const model of models) {
    const fields = new Map<string, RelationField>();
    for (const line of (modelBody(source, model) ?? "").split("\n")) {
      const field = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(\[\])?\??(?:\s|$)/.exec(line);
      if (!field || !known.has(field[2] as string)) continue;
      const name = /@relation\s*\(\s*(?:name\s*:\s*)?"([^"]*)"/.exec(line)?.[1];
      fields.set(field[1] as string, { model: field[2] as string, list: Boolean(field[3]), name });
    }
    out.set(model, fields);
  }
  return out;
}

/** The field on the other side of a relation: on the model `field` reaches, pointing back at `model`. */
export function backField(
  fields: Map<string, Map<string, RelationField>>,
  model: string,
  field: string,
): { name: string; list: boolean } | undefined {
  const relation = fields.get(model)?.get(field);
  if (!relation) return undefined;
  for (const [name, other] of fields.get(relation.model) ?? []) {
    if (other.model !== model || other.name !== relation.name) continue;
    // A relation from a model to itself has both sides on that model.
    if (relation.model === model && name === field) continue;
    return { name, list: other.list };
  }
  return undefined;
}
