import type { Checkpoint } from "../checkpoint";
import { parseDuration } from "../duration";
import { OpentrailError } from "../errors";
import { notSet, refuseUnset, unlessBuilding } from "../given";
import { httpError, isRedirect, NO_REDIRECT } from "../http-sink";
import type { Duration, EventFormat, OpentrailPlugin } from "../plugin";
import type { AuditEvent } from "../types";
import { encodePath, hex, type S3Credentials, sha256, signRequest } from "./sigv4";

export type { S3Credentials };

/** Where to write and how to sign. Works with Amazon S3 and with S3-compatible stores such as Cloudflare R2 and MinIO. */
export interface S3Options {
  bucket: string;
  /** The bucket's region, such as `"eu-west-1"`. Cloudflare R2 uses `"auto"`. */
  region: string;
  /** Access keys, or a function that returns them (called for every request, so it can refresh them). */
  credentials: S3Credentials | (() => S3Credentials | Promise<S3Credentials>);
  /**
   * Another S3-compatible service, such as `https://<account>.r2.cloudflarestorage.com`
   * or `http://localhost:9000` for MinIO. Default Amazon S3 in `region`,
   * under `amazonaws.com.cn` in the China regions. Give it for other AWS
   * partitions, such as GovCloud's FIPS endpoints.
   */
  endpoint?: string | URL;
  /**
   * Puts the bucket in the path instead of the host name. Default `true` with
   * `endpoint` or a bucket name with a dot (which TLS can't match as a host
   * name), `false` otherwise.
   */
  forcePathStyle?: boolean;
  /** Put before every object key. Default `"opentrail/"`. */
  prefix?: string;
  /**
   * Locks every object for this long, so nobody can change or delete it, a
   * database admin included. The bucket must have Object Lock turned on.
   * `COMPLIANCE` can't be lifted by anyone before the time is up; `GOVERNANCE`
   * can be, by users with a special permission.
   */
  objectLock?: { mode: "GOVERNANCE" | "COMPLIANCE"; retain: Duration };
  /** Gives up on a request after this long. Default `"30s"`. */
  timeout?: Duration;
  /** The fetch to use. Default the global `fetch`. */
  fetch?: typeof fetch;
}

export interface S3SinkOptions extends S3Options {
  /** The sink's id, which names its delivery mark. Default `"s3"`. Give each S3 sink its own id. */
  id?: string;
  /**
   * Writes each line in another shape, such as `ocsf()` from
   * `opentrail/formats`. Default Opentrail's own JSON.
   */
  format?: EventFormat;
  /** Events per object. Default 1000. */
  batchSize?: number;
  /**
   * Holds a batch smaller than `batchSize` until its oldest event is this
   * old, so a quiet time doesn't make many tiny objects. Default `"5m"`;
   * `0` writes each run's events at once.
   */
  maxWait?: Duration;
  /** Where to start the first time: every stored event, or only new ones. Default `"beginning"`. */
  startFrom?: "beginning" | "now";
  /** Waits between tries after a failure. Default 1s, doubling up to 5m. */
  retry?: { base?: Duration; max?: Duration };
  /**
   * What to do with an event the receiver refuses for good. `"stop"`, the
   * default, keeps trying it and holds the events after it; `"skip"` keeps a
   * dead letter (see `audit.deadLetters()`) and goes on.
   */
  onRejected?: "stop" | "skip";
}

/** Writes objects to one bucket. */
export interface S3Writer {
  /**
   * Writes one object and resolves once S3 has stored it. With `once`, an
   * object that is already there stays as it is.
   */
  put(key: string, body: string, contentType: string, opts?: { once?: boolean }): Promise<void>;
  /** The object key for a name, with the prefix. */
  key(name: string): string;
}

/** Amazon S3's host in a region. The China regions are a partition of their own, under amazonaws.com.cn. */
function amazonHost(region: string): string {
  return `s3.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}`;
}

function base64(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

/** Refuses access keys that aren't set, which S3 would answer with a 403 that says nothing of it. */
function checked(credentials: S3Credentials): S3Credentials {
  for (const name of ["accessKeyId", "secretAccessKey"] as const) {
    if (!credentials[name]) throw notSet(`S3 credentials.${name}`);
  }
  return credentials;
}

/** Makes a writer for one bucket. `s3Sink` and `archiveCheckpoints` use it; you can too. */
export function s3Writer(options: S3Options): S3Writer {
  return unlessBuilding(
    () => createWriter(options),
    (error) => ({ key: (name) => name, put: () => Promise.reject(error) }),
  );
}

function createWriter(options: S3Options): S3Writer {
  refuseUnset(options, ["bucket", "region"], "S3");
  if (typeof options.bucket !== "string" || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(options.bucket)) {
    throw new OpentrailError("CONFIG", "S3 needs a valid bucket name.");
  }
  if (typeof options.region !== "string" || options.region.length === 0) {
    throw new OpentrailError("CONFIG", "S3 needs a region, such as us-east-1 (or auto for Cloudflare R2).");
  }
  if (!options.credentials) throw new OpentrailError("CONFIG", "S3 needs credentials.");
  if (typeof options.credentials !== "function") checked(options.credentials);
  const endpoint = new URL(options.endpoint ?? `https://${amazonHost(options.region)}`);
  if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") {
    throw new OpentrailError("CONFIG", "The S3 endpoint must be an http or https URL.");
  }
  const pathStyle = options.forcePathStyle ?? (options.endpoint !== undefined || options.bucket.includes("."));
  // Keep a path on the endpoint, such as a proxy's /s3.
  const path = endpoint.pathname.replace(/\/+$/, "");
  const base = pathStyle
    ? `${endpoint.origin}${path}/${options.bucket}`
    : `${endpoint.protocol}//${options.bucket}.${endpoint.host}${path}`;
  const prefix = options.prefix ?? "opentrail/";
  const timeout = parseDuration(options.timeout ?? "30s", "timeout");
  const lock = options.objectLock;
  if (lock && lock.mode !== "GOVERNANCE" && lock.mode !== "COMPLIANCE") {
    throw new OpentrailError("CONFIG", "objectLock.mode must be GOVERNANCE or COMPLIANCE.");
  }
  const retain = lock ? parseDuration(lock.retain, "objectLock.retain") : 0;
  if (lock && retain <= 0) throw new OpentrailError("CONFIG", "objectLock.retain must be longer than 0.");
  const send = options.fetch ?? globalThis.fetch;
  if (typeof send !== "function") throw new OpentrailError("CONFIG", "S3 needs fetch. Pass `fetch`.");

  return {
    key: (name) => `${prefix}${name}`,
    async put(key, body, contentType, opts = {}) {
      const credentials =
        typeof options.credentials === "function" ? checked(await options.credentials()) : options.credentials;
      const bytes = new TextEncoder().encode(body);
      const digest = await sha256(bytes);
      const headers: Record<string, string> = {
        "content-type": contentType,
        // Object Lock needs a checksum on every upload; S3 also uses it to check the body arrived whole.
        "x-amz-checksum-sha256": base64(digest),
        "x-amz-sdk-checksum-algorithm": "SHA256",
      };
      if (opts.once) headers["if-none-match"] = "*";
      if (lock) {
        headers["x-amz-object-lock-mode"] = lock.mode;
        headers["x-amz-object-lock-retain-until-date"] = new Date(Date.now() + retain).toISOString();
      }
      const url = `${base}${encodePath(`/${key}`)}`;
      const signed = await signRequest({
        method: "PUT",
        url,
        headers,
        payloadHash: hex(digest),
        region: options.region,
        credentials,
      });
      const response = await send(url, {
        ...NO_REDIRECT,
        method: "PUT",
        headers: signed,
        body: bytes,
        signal: AbortSignal.timeout(timeout),
      });
      // 412: with If-None-Match, the object is already there.
      if (response.ok || (opts.once && response.status === 412)) {
        await response.body?.cancel().catch(() => {});
        return;
      }
      const text = await response.text().catch(() => "");
      const code = /<Code>([^<]{1,80})<\/Code>/.exec(text)?.[1];
      // A redirect (PermanentRedirect) means another region or endpoint.
      const hint = isRedirect(response) ? " Redirects aren't followed: check the region and endpoint." : "";
      // Most S3 refusals are about the setup (keys, region, bucket, Object
      // Lock), so they are retried; only an object too large is refused for good.
      const permanent = code === "EntityTooLarge" || response.status === 413;
      throw httpError(
        response,
        `S3 answered ${response.status || "with a redirect"}${code ? ` (${code})` : ""} for ${key}.${hint}`,
        permanent,
      );
    },
  };
}

function day(date: Date): string {
  return date.toISOString().slice(0, 10).replace(/-/g, "/");
}

/**
 * Archives events to S3 after they commit: one object per batch of up to
 * `batchSize` events, or what `maxWait` (5 minutes) gathered, with one
 * JSON event per line (NDJSON), under
 * `<prefix>events/<yyyy>/<mm>/<dd>/<first id>_<last id>.ndjson`. With
 * `objectLock`, each object is locked for the time you set, so nobody can
 * change or delete the archive, a database admin included. A batch sent
 * again goes to the same key.
 *
 * ```ts
 * const audit = opentrail({
 *   database: drizzleAdapter(db),
 *   plugins: [
 *     s3Sink({
 *       bucket: "acme-audit-archive",
 *       region: "eu-west-1",
 *       credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY },
 *       objectLock: { mode: "COMPLIANCE", retain: "400d" },
 *     }),
 *   ],
 * });
 * audit.startDelivery();
 * ```
 */
export function s3Sink(options: S3SinkOptions): OpentrailPlugin {
  const writer = s3Writer(options);
  const { format } = options;
  return {
    id: options.id ?? "s3",
    sink: {
      batchSize: options.batchSize ?? 1000,
      // Every request has its own limit, `timeout`.
      timeout: 0,
      maxWait: options.maxWait ?? "5m",
      startFrom: options.startFrom,
      retry: options.retry,
      onRejected: options.onRejected,
      async send(events: AuditEvent[]) {
        const first = events[0];
        const last = events[events.length - 1];
        if (!first || !last) return;
        const body = `${events.map((e) => JSON.stringify(format ? format.format(e) : e)).join("\n")}\n`;
        await writer.put(
          writer.key(`events/${day(first.occurredAt)}/${first.id}_${last.id}.ndjson`),
          body,
          "application/x-ndjson",
        );
      },
    },
  };
}

/**
 * Copies checkpoints to S3, one object each under
 * `<prefix>checkpoints/<seq>_<hash>.json`. Run it after `audit.checkpoint()`.
 * A copy is never written over, and with `objectLock` never deleted, so
 * someone who can rewrite both the events and the checkpoint table can't make
 * it agree: `verify({ expect: hash })` with a hash from the bucket catches them.
 *
 * ```ts
 * const { created } = await audit.checkpoint();
 * await archiveCheckpoints(created, { bucket, region, credentials, objectLock: { mode: "COMPLIANCE", retain: "400d" } });
 * ```
 */
export async function archiveCheckpoints(
  checkpoints: readonly Checkpoint[],
  options: S3Options | S3Writer,
): Promise<{ archived: number }> {
  const writer = "put" in options ? options : s3Writer(options);
  for (const cp of checkpoints) {
    const body = JSON.stringify({ ...cp, createdAt: cp.createdAt.toISOString() });
    const name = `checkpoints/${String(cp.seq).padStart(12, "0")}_${cp.hash}.json`;
    await writer.put(writer.key(name), body, "application/json", { once: true });
  }
  return { archived: checkpoints.length };
}
