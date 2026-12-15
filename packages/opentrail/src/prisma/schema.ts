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

function modelBody(source: string, name: string): string | undefined {
  const re = new RegExp(`(^|\\n)\\s*model\\s+${name}\\s*\\{`);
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

/** The field list of a block attribute: `@@id([a, b])` or `@@id(fields: [a, b], name: "x")`. */
function blockFields(body: string, attribute: string): string[] | undefined {
  const re = new RegExp(`@@${attribute}\\s*\\(\\s*(?:fields\\s*:\\s*)?\\[([^\\]]*)\\]`);
  const match = re.exec(body);
  if (!match?.[1]) return undefined;
  const fields = match[1]
    .split(",")
    .map((f) => f.trim().replace(/\(.*$/, "").trim())
    .filter(Boolean);
  return fields.length > 0 ? fields : undefined;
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

/** Finds the identifying fields and table name of a model, or `undefined` if the model isn't in the schema. */
export function readModelKeys(schema: string, model: string): ModelKeys | undefined {
  const source = stripComments(schema);
  const body = modelBody(source, model);
  if (body === undefined) return undefined;
  const table = /@@map\s*\(\s*(?:name\s*:\s*)?"([^"]+)"/.exec(body)?.[1] ?? model;
  const single = fieldsWith(body, "id");
  let id: string[] = [];
  if (single.length === 1) id = single;
  else id = blockFields(body, "id") ?? [];
  if (id.length === 0) {
    const unique = fieldsWith(body, "unique");
    id = unique.length > 0 ? [unique[0] as string] : (blockFields(body, "unique") ?? []);
  }
  return { id, table };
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
