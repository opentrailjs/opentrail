// The S3 sink against a local fake, and against a real S3 server when OPENTRAIL_S3_URL is set:
//   docker compose up -d s3
//   OPENTRAIL_S3_URL=http://localhost:9000 pnpm test
// OPENTRAIL_S3_ACCESS_KEY and OPENTRAIL_S3_SECRET_KEY default to the server in docker-compose.yml.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { memoryAdapter } from "../../src/adapters/memory";
import { ocsf } from "../../src/formats";
import { idTimestamp, minIdAt } from "../../src/id";
import { opentrail } from "../../src/opentrail";
import { archiveCheckpoints, s3Sink, s3Writer } from "../../src/s3";
import { encodePath, hex, sha256, signRequest } from "../../src/s3/sigv4";
import type { StoredEvent } from "../../src/types";

const credentials = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};

describe("signRequest", () => {
  it("matches AWS's own signer", async () => {
    // The expected signature was made with @smithy/signature-v4, which the AWS SDK uses.
    const body = "hello\n";
    const path = encodePath("/my-bucket/opentrail/events/2026/12/13/a b*(x)!.ndjson");
    expect(path).toBe("/my-bucket/opentrail/events/2026/12/13/a%20b%2A%28x%29%21.ndjson");
    const headers = await signRequest({
      method: "PUT",
      url: `http://localhost:9000${path}`,
      headers: {
        "Content-Type": "application/x-ndjson",
        "x-amz-checksum-sha256": "abc=",
        "x-amz-object-lock-mode": "COMPLIANCE",
      },
      payloadHash: hex(await sha256(body)),
      region: "us-east-1",
      credentials: { ...credentials, sessionToken: "tok" },
      now: new Date("2026-12-13T15:00:00Z"),
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261213/us-east-1/s3/aws4_request, " +
        "SignedHeaders=content-type;host;x-amz-checksum-sha256;x-amz-content-sha256;x-amz-date;x-amz-object-lock-mode;x-amz-security-token, " +
        "Signature=00faa1662b1011ac2a92dd451487b793ccc54ea826b265411a55ee6db55dfee1",
    );
    expect(headers["x-amz-security-token"]).toBe("tok");
  });
});

interface Put {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

/** A fake S3 that answers with the next status in `statuses` (then 200). */
async function fakeS3(statuses: number[] = []) {
  const puts: Put[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      puts.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      res.statusCode = statuses.shift() ?? 200;
      res.end(res.statusCode === 200 ? "" : "<Error><Code>SlowDown</Code></Error>");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, puts };
}

describe("s3Sink", () => {
  it("writes one signed, checksummed and locked NDJSON object per batch", async () => {
    const { endpoint, puts } = await fakeS3();
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [
        s3Sink({
          bucket: "audit-archive",
          region: "eu-west-1",
          endpoint,
          credentials,
          batchSize: 2,
          maxWait: 0,
          objectLock: { mode: "COMPLIANCE", retain: "400d" },
        }),
      ],
      logger: { warn: () => {} },
    });
    for (const action of ["invoice.created", "invoice.paid", "invoice.sent"]) await audit.log({ action });
    expect((await audit.deliver()).sinks[0]).toMatchObject({ id: "s3", sent: 3, caughtUp: true });
    expect(puts).toHaveLength(2);

    const lines =
      puts[0]?.body
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)) ?? [];
    expect(lines.map((e) => e.action)).toEqual(["invoice.created", "invoice.paid"]);
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, "/");
    expect(puts[0]?.method).toBe("PUT");
    expect(puts[0]?.url).toBe(`/audit-archive/opentrail/events/${day}/${lines[0].id}_${lines[1].id}.ndjson`);
    const h = puts[0]?.headers ?? {};
    expect(h["content-type"]).toBe("application/x-ndjson");
    expect(h["x-amz-checksum-sha256"]).toBe(
      Buffer.from(await sha256(new TextEncoder().encode(puts[0]?.body))).toString("base64"),
    );
    expect(h["x-amz-object-lock-mode"]).toBe("COMPLIANCE");
    const until = Date.parse(h["x-amz-object-lock-retain-until-date"] as string);
    expect(Math.round((until - Date.now()) / 86_400_000)).toBe(400);
    expect(h.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/eu-west-1\/s3\/aws4_request/,
    );
  });

  it("sends the batch again to the same key when S3 refuses it, and takes a format", async () => {
    const { endpoint, puts } = await fakeS3([503]);
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [
        s3Sink({
          bucket: "audit-archive",
          region: "auto",
          endpoint,
          credentials,
          format: ocsf(),
          maxWait: 0,
          retry: { base: 0 },
        }),
      ],
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created" });
    const first = (await audit.deliver()).sinks[0];
    expect(String(first?.error)).toMatch(/S3 answered 503 \(SlowDown\)/);
    expect((await audit.deliver({ force: true })).sinks[0]).toMatchObject({ sent: 1, caughtUp: true });
    expect(puts[1]?.url).toBe(puts[0]?.url);
    expect(JSON.parse(puts[1]?.body ?? "")).toMatchObject({ class_uid: 3004, activity_id: 1 });
  });

  it("holds a small batch for 5 minutes by default, so a quiet time doesn't make many tiny objects", async () => {
    const { endpoint, puts } = await fakeS3();
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [s3Sink({ bucket: "audit-archive", region: "auto", endpoint, credentials })],
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created" });
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 0, held: 1, caughtUp: true });
    expect(puts).toHaveLength(0);
  });

  it("sends a failed batch again under the same key, and an event that committed late in the next object", async () => {
    const { endpoint, puts } = await fakeS3([503]);
    const database = memoryAdapter();
    const audit = opentrail({
      database,
      plugins: [
        s3Sink({ bucket: "audit-archive", region: "auto", endpoint, credentials, maxWait: 0, retry: { base: 0 } }),
      ],
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created" });
    await audit.log({ action: "invoice.updated" });
    expect((await audit.deliver()).sinks[0]?.error).toBeDefined();
    // An event made just before the batch's first one commits now, as at the end of a long transaction.
    const [first] = database.events.map((e) => e.id).sort();
    const late = `${minIdAt(idTimestamp(first as string) - 1).slice(0, -1)}1`;
    await database.insert([{ ...(database.events[0] as StoredEvent), id: late, action: "invoice.paid" }]);
    expect((await audit.deliver({ force: true })).sinks[0]).toMatchObject({ sent: 3 });
    expect(puts).toHaveLength(3);
    expect(puts[1]?.url).toBe(puts[0]?.url);
    expect(puts[1]?.body).toBe(puts[0]?.body);
    expect(puts[2]?.url).toContain(`/${late}_${late}.ndjson`);
  });

  it("uses the bucket in the host name for Amazon S3, and checks its options", async () => {
    const urls: string[] = [];
    const writer = s3Writer({
      bucket: "audit-archive",
      region: "eu-west-1",
      credentials: async () => credentials,
      fetch: async (url) => {
        urls.push(String(url));
        return new Response(null, { status: 200 });
      },
    });
    await writer.put(writer.key("x.json"), "{}", "application/json");
    expect(urls).toEqual(["https://audit-archive.s3.eu-west-1.amazonaws.com/opentrail/x.json"]);
    expect(() => s3Writer({ bucket: "Bad_Bucket", region: "x", credentials })).toThrow(/bucket/);
    expect(() =>
      s3Writer({ bucket: "audit", region: "x", credentials, objectLock: { mode: "LEGAL" as never, retain: "1d" } }),
    ).toThrow(/GOVERNANCE or COMPLIANCE/);
  });

  it("refuses access keys that aren't set, instead of signing with them", async () => {
    const unset: string | undefined = undefined;
    const bucket = { bucket: "audit-archive", region: "eu-west-1" };
    expect(() => s3Sink({ ...bucket, credentials: { accessKeyId: unset, secretAccessKey: "key" } })).toThrow(
      /credentials.accessKeyId isn't set/,
    );
    expect(() => s3Sink({ ...bucket, credentials: { accessKeyId: "id", secretAccessKey: unset } })).toThrow(
      /credentials.secretAccessKey isn't set/,
    );
    // Keys from a function are only known when a batch goes.
    const { endpoint, puts } = await fakeS3();
    const warnings: string[] = [];
    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [
        s3Sink({
          ...bucket,
          endpoint,
          maxWait: 0,
          credentials: () => ({ accessKeyId: unset, secretAccessKey: "key" }),
        }),
      ],
      logger: { warn: (m, error) => void warnings.push(`${m} ${error}`) },
    });
    await audit.log({ action: "invoice.created" });
    expect((await audit.deliver()).sinks[0]).toMatchObject({ sent: 0 });
    expect(puts).toEqual([]);
    expect(warnings.join()).toMatch(/credentials.accessKeyId isn't set/);
  });

  it("uses the amazonaws.com.cn host names in the AWS China regions", async () => {
    const urls: string[] = [];
    for (const region of ["cn-north-1", "cn-northwest-1"]) {
      const writer = s3Writer({
        bucket: "audit-archive",
        region,
        credentials,
        fetch: async (url) => {
          urls.push(String(url));
          return new Response(null, { status: 200 });
        },
      });
      await writer.put(writer.key("x.json"), "{}", "application/json");
    }
    expect(urls).toEqual([
      "https://audit-archive.s3.cn-north-1.amazonaws.com.cn/opentrail/x.json",
      "https://audit-archive.s3.cn-northwest-1.amazonaws.com.cn/opentrail/x.json",
    ]);
  });

  it("archiveCheckpoints writes one object per checkpoint, and never writes over one", async () => {
    // The second run finds each object there: S3 answers 412 to If-None-Match.
    const { endpoint, puts } = await fakeS3([200, 412, 503]);
    const audit = opentrail({
      database: memoryAdapter(),
      secret: "checkpoint-secret-that-is-32-chars-long",
      checkpoints: { delay: 0 },
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created" });
    await new Promise((r) => setTimeout(r, 5));
    const { created } = await audit.checkpoint();
    const options = { bucket: "audit-archive", region: "auto", endpoint, credentials };
    expect(await archiveCheckpoints(created, options)).toEqual({ archived: 1 });
    expect(puts[0]?.url).toBe(`/audit-archive/opentrail/checkpoints/000000000001_${created[0]?.hash}.json`);
    expect(puts[0]?.headers["if-none-match"]).toBe("*");
    expect(puts[0]?.headers.authorization).toContain("if-none-match");
    expect(await archiveCheckpoints(created, options)).toEqual({ archived: 1 });
    await expect(archiveCheckpoints(created, options)).rejects.toThrow("S3 answered 503");
    expect(JSON.parse(puts[0]?.body ?? "")).toMatchObject({ seq: 1, count: 1, hash: created[0]?.hash });
  });
});

const S3_URL = process.env.OPENTRAIL_S3_URL;
const server = {
  accessKeyId: process.env.OPENTRAIL_S3_ACCESS_KEY ?? "opentrail",
  secretAccessKey: process.env.OPENTRAIL_S3_SECRET_KEY ?? "opentrail-secret",
};

/** A signed request to the S3 server with an empty body, for the test's own setup and checks. */
async function call(method: string, path: string, headers: Record<string, string> = {}, query = "") {
  const url = `${S3_URL}${encodePath(path)}${query}`;
  const signed = await signRequest({
    method,
    url,
    headers,
    payloadHash: hex(await sha256("")),
    region: "us-east-1",
    credentials: server,
  });
  return fetch(url, { method, headers: signed });
}

describe.skipIf(!S3_URL)("s3Sink on a real S3 server", () => {
  it("archives events in a bucket with Object Lock, and the objects can't be deleted", async () => {
    const bucket = `opentrail-${randomUUID().slice(0, 8)}`;
    const made = await call("PUT", `/${bucket}`, { "x-amz-bucket-object-lock-enabled": "true" });
    expect(made.status).toBe(200);

    const audit = opentrail({
      database: memoryAdapter(),
      plugins: [
        s3Sink({
          bucket,
          region: "us-east-1",
          endpoint: S3_URL,
          credentials: server,
          maxWait: 0,
          objectLock: { mode: "GOVERNANCE", retain: "1d" },
        }),
      ],
      logger: { warn: () => {} },
    });
    await audit.log({ action: "invoice.created", target: { type: "invoice", id: "inv_1" } });
    await audit.log({ action: "invoice.paid", target: { type: "invoice", id: "inv_1" } });
    const report = (await audit.deliver()).sinks[0];
    expect(report?.error).toBeUndefined();
    expect(report).toMatchObject({ sent: 2, caughtUp: true });

    const listing = await (await call("GET", `/${bucket}`)).text();
    const key = /<Key>([^<]+)<\/Key>/.exec(listing)?.[1] ?? "";
    expect(key).toMatch(/^opentrail\/events\/\d{4}\/\d{2}\/\d{2}\/.+\.ndjson$/);
    const object = await call("GET", `/${bucket}/${key}`);
    const versionId = object.headers.get("x-amz-version-id") ?? "";
    const retention = await (await call("GET", `/${bucket}/${key}`, {}, "?retention")).text();
    expect(retention).toMatch(/<Mode>GOVERNANCE<\/Mode>/);
    const lines = (await object.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.map((e) => e.action)).toEqual(["invoice.created", "invoice.paid"]);

    // A checkpoint's copy is written once: a second run leaves it, and a forged one can't take its place.
    const signing = { database: memoryAdapter(), secret: "checkpoint-secret-that-is-32-chars-long" };
    const signed = opentrail({ ...signing, checkpoints: { delay: 0 } });
    await signed.log({ action: "invoice.created" });
    await new Promise((r) => setTimeout(r, 5));
    const { created } = await signed.checkpoint();
    const writer = s3Writer({ bucket, region: "us-east-1", endpoint: S3_URL, credentials: server });
    await archiveCheckpoints(created, writer);
    await archiveCheckpoints(created, writer);
    const forged = created.map((c) => ({ ...c, root: "forged", hash: "forged" }));
    await archiveCheckpoints(forged, writer);
    const copies = await (await call("GET", `/${bucket}`, {}, "?prefix=opentrail%2Fcheckpoints%2F")).text();
    expect([...copies.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]).sort()).toEqual(
      [created[0]?.hash, "forged"].map((h) => `opentrail/checkpoints/000000000001_${h}.json`).sort(),
    );
    const versions = await (await call("GET", `/${bucket}`, {}, "?prefix=opentrail%2Fcheckpoints%2F&versions=")).text();
    expect([...versions.matchAll(/<Version>/g)]).toHaveLength(2);

    // A locked version can't be deleted, not even by the bucket's owner.
    const del = await call("DELETE", `/${bucket}/${key}`, {}, `?versionId=${encodeURIComponent(versionId)}`);
    expect(del.status).toBe(403);
  });
});
