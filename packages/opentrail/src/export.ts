/**
 * `audit.export()`: events as CSV or NDJSON, written as a stream so a large
 * export never sits in memory. Loads the first time it is used.
 */
import { OpentrailError } from "./errors";
import type { AuditEvent } from "./types";

export type ExportFormat = "csv" | "ndjson";

/** The CSV columns, in order. JSON values (changes, metadata, fields) are written as JSON text. */
export const CSV_COLUMNS = [
  "id",
  "occurred_at",
  "action",
  "outcome",
  "actor_type",
  "actor_id",
  "actor_name",
  "on_behalf_of",
  "target_type",
  "target_id",
  "target_name",
  "organization_id",
  "trace_id",
  "request_id",
  "ip",
  "user_agent",
  "source",
  "idempotency_key",
  "changes",
  "metadata",
  "fields",
] as const;

function json(value: unknown): string {
  return value === undefined ? "" : JSON.stringify(value);
}

/**
 * One CSV cell. A value that a spreadsheet would run as a formula gets a `'`
 * in front, so opening an export can't run something an event's author typed.
 */
export function csvCell(value: string): string {
  let v = value;
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function csvRow(e: AuditEvent): string {
  const values: string[] = [
    e.id,
    e.occurredAt.toISOString(),
    e.action,
    e.outcome,
    e.actor.type,
    e.actor.id,
    e.actor.name ?? "",
    e.actor.onBehalfOf ?? "",
    e.target?.type ?? "",
    e.target?.id ?? "",
    e.target?.name ?? "",
    e.organizationId ?? "",
    e.context?.traceId ?? "",
    e.context?.requestId ?? "",
    e.context?.ip ?? "",
    e.context?.userAgent ?? "",
    e.context?.source ?? "",
    e.idempotencyKey ?? "",
    json(e.changes),
    json(e.metadata),
    json(e.fields),
  ];
  return `${values.map(csvCell).join(",")}\r\n`;
}

/** An export read in full: what `GET {basePath}/export` answers with. */
export interface ExportFile {
  body: string;
  /** Events in the file. */
  count: number;
  /** Set when more events matched than the file holds: pass it as `cursor` for the next part. */
  nextCursor?: string;
}

/**
 * Reads up to `max` events into one file before anything is sent, so a
 * database error answers as an error and not as a file cut short, and the
 * answer can say whether events were left out. Only for a bounded `max`:
 * `exportStream` writes any number as it reads them.
 */
export async function exportFile(
  format: ExportFormat,
  max: number,
  pageSize: number,
  next: (cursor: string | undefined, limit: number) => Promise<{ events: AuditEvent[]; nextCursor?: string }>,
): Promise<ExportFile> {
  if (format !== "csv" && format !== "ndjson") {
    throw new OpentrailError("INVALID_QUERY", 'format must be "csv" or "ndjson".');
  }
  const parts: string[] = format === "csv" ? [`\uFEFF${CSV_COLUMNS.join(",")}\r\n`] : [];
  let count = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = await next(cursor, Math.min(pageSize, max - count));
    for (const e of page.events) parts.push(format === "csv" ? csvRow(e) : `${JSON.stringify(e)}\n`);
    count += page.events.length;
    cursor = page.nextCursor;
    if (!cursor || page.events.length === 0) return { body: parts.join(""), count };
    if (count >= max) return { body: parts.join(""), count, nextCursor: cursor };
  }
}

/**
 * Turns pages of events into a byte stream. `next(cursor)` returns one page
 * and the cursor for the one after it. Pages are read as the stream is read.
 */
export function exportStream(
  format: ExportFormat,
  maxEvents: number | undefined,
  next: (cursor: string | undefined) => Promise<{ events: AuditEvent[]; nextCursor?: string }>,
): ReadableStream<Uint8Array> {
  if (format !== "csv" && format !== "ndjson") {
    throw new OpentrailError("INVALID_QUERY", 'format must be "csv" or "ndjson".');
  }
  if (maxEvents !== undefined && (!Number.isInteger(maxEvents) || maxEvents < 1)) {
    throw new OpentrailError("INVALID_QUERY", "max must be a whole number of at least 1.");
  }
  const encoder = new TextEncoder();
  let cursor: string | undefined;
  let started = false;
  let finished = false;
  let written = 0;
  const max = maxEvents ?? Number.POSITIVE_INFINITY;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!started) {
        started = true;
        if (format === "csv") {
          // The byte order mark tells Excel the file is UTF-8, so names in Amharic or Arabic show as written.
          controller.enqueue(encoder.encode(`\uFEFF${CSV_COLUMNS.join(",")}\r\n`));
          return;
        }
      }
      if (finished || written >= max) {
        controller.close();
        return;
      }
      const page = await next(cursor);
      const events = page.events.slice(0, max - written);
      written += events.length;
      if (!page.nextCursor || page.events.length === 0) finished = true;
      cursor = page.nextCursor;
      const text = events.map((e) => (format === "csv" ? csvRow(e) : `${JSON.stringify(e)}\n`)).join("");
      if (text) controller.enqueue(encoder.encode(text));
      if (finished || written >= max) controller.close();
    },
  });
}
