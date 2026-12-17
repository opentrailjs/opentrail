/**
 * The personal data settings, key table and option checks: the small part of
 * per-person encryption that loads with `opentrail()`. The code that
 * encrypts, decrypts and erases is in personal-data.ts and loads the first
 * time an event needs it.
 */

import { parseDuration } from "./duration";
import { OpentrailError } from "./errors";
import type { Duration } from "./plugin";
import type { ColumnNames } from "./schema";
import { missingSecret } from "./secret";
import type { AuditEvent, TableDef } from "./types";

/** The key table's name when `personalData.tableName` isn't set. */
export const DEFAULT_KEY_TABLE = "audit_subject_key";

/** What an erased value in `changes` reads as, like `[REDACTED]` for redaction. */
export const ERASED = "[ERASED]";

/** The action `audit.erase()` logs. It passes `strictActions` without being declared. */
export const ERASE_ACTION = "personal_data.erased";

/** Whose personal data each part of an event is. A part with no subject is stored in plain text. */
export interface EventSubjects {
  /** The actor's name, and the IP address and user agent of the request. */
  actor?: string;
  /** The target's name, the changes and the metadata. */
  target?: string;
}

export interface PersonalDataOptions {
  /**
   * Names the person each part of an event belongs to. Their key encrypts
   * that part, and `audit.erase(id)` makes it unreadable for good. Default:
   * the actor part belongs to `actor.id` when the actor is a user (or to
   * `actor.onBehalfOf`), and the target part to `target.id` when the target
   * is a user. Return `undefined` for a part to keep it in plain text.
   *
   * ```ts
   * subjects: (event) => ({
   *   actor: event.actor.type === "user" ? event.actor.id : undefined,
   *   target: event.target?.type === "customer" ? event.target.id : undefined,
   * })
   * ```
   */
  subjects?: (event: AuditEvent) => EventSubjects;
  /** The table that holds one encrypted key per person. Default `audit_subject_key`. */
  tableName?: string;
  /** Renamed columns of that table, by field name. */
  fields?: ColumnNames<SubjectKeyField>;
  /**
   * How long a key stays in memory after it is read. Another process that
   * erases the person is seen after this long at most. Default `"60s"`; `0` turns it off.
   */
  cacheTtl?: Duration;
  /**
   * Gives sinks and `retention.archive` the events with personal data still
   * encrypted, so erasing a person also makes the copies they keep
   * unreadable. Read them back with `audit.decrypt()`. Default `false`: they
   * get readable events, and a copy made before an erasure keeps the data.
   */
  encryptCopies?: boolean;
}

/** One row per person: their data key, encrypted with the secret, until they are erased. */
export function subjectKeyTable() {
  return {
    primaryKey: "id",
    fields: {
      /** A hash of the subject id, so the table doesn't list who has a key. */
      id: { type: "string", required: true },
      /** The person's data key, encrypted with the secret. Emptied by `erase()`. */
      key: { type: "string" },
      createdAt: { type: "date", required: true },
      erasedAt: { type: "date" },
    },
  } satisfies TableDef;
}

/** The personal data key table's fields, for `personalData.fields`. */
export type SubjectKeyField = keyof ReturnType<typeof subjectKeyTable>["fields"];

/** The default `subjects`: users are people; systems, API keys and agents aren't. */
export function defaultSubjects(event: AuditEvent): EventSubjects {
  return {
    actor: event.actor.type === "user" ? event.actor.id : event.actor.onBehalfOf,
    target: event.target?.type === "user" ? event.target.id : undefined,
  };
}

/** The checked settings. */
export interface PersonalDataConfig {
  secrets: string[];
  tableName: string;
  subjects: (event: AuditEvent) => EventSubjects;
  cacheTtl: number;
  encryptCopies: boolean;
}

/** Checks the options once, when `opentrail()` runs, so a bad secret fails at startup. */
export function resolvePersonalDataOptions(
  options: PersonalDataOptions,
  secret: readonly string[] | undefined,
): PersonalDataConfig {
  if (!secret) throw missingSecret("personalData");
  const secrets = secret;
  if (options.subjects !== undefined && typeof options.subjects !== "function") {
    throw new OpentrailError("CONFIG", "personalData.subjects must be a function.");
  }
  return {
    secrets: [...secrets],
    tableName: options.tableName ?? DEFAULT_KEY_TABLE,
    subjects: options.subjects ?? defaultSubjects,
    cacheTtl: parseDuration(options.cacheTtl ?? "60s", "personalData.cacheTtl"),
    encryptCopies: options.encryptCopies === true,
  };
}
