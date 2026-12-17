import type { OpentrailSchema } from "../../../src/types.ts";

/**
 * Plugin columns and tables for the delivery tests: what `opentrailSchema()` returns
 * for the plugins in test/prisma/delivery.test.ts. That test checks the two match.
 * No runtime imports: prepare.ts loads this with plain Node.
 */
export const OUTBOX_SCHEMA: OpentrailSchema = {
  fields: { region: { type: "string", required: true, index: true }, reviewedAt: { type: "date" } },
  tables: {
    outbox_delivery: {
      primaryKey: "sinkId",
      fields: {
        sinkId: { type: "string", required: true },
        position: { type: "string" },
        recent: { type: "json", required: true },
        failedBatch: { type: "json" },
        attempts: { type: "number", required: true },
        nextAttemptAt: { type: "date" },
        lastError: { type: "string" },
        updatedAt: { type: "date", required: true },
        leaseToken: { type: "string" },
        leaseUntil: { type: "date" },
      },
    },
    outbox_dead_letter: {
      primaryKey: "id",
      fields: {
        id: { type: "string", required: true },
        sinkId: { type: "string", required: true },
        eventId: { type: "string", required: true },
        error: { type: "string", required: true },
        skippedAt: { type: "date", required: true },
        resentAt: { type: "date" },
      },
    },
    // The rate limit's table, with rateLimit: { storage: "database" }.
    outbox_rate_limit: {
      primaryKey: "key",
      fields: {
        key: { type: "string", required: true },
        count: { type: "number", required: true },
        resetAt: { type: "date", required: true },
        token: { type: "string" },
      },
    },
    // A plugin table with an optional JSON field (NOTE_TABLE in test/core/json-checks.ts).
    outbox_note: {
      primaryKey: "id",
      fields: {
        id: { type: "string", required: true },
        owner: { type: "string" },
        data: { type: "json" },
      },
    },
  },
};

/**
 * Plugin columns and the checkpoint table for the checkpoint tests: what
 * `opentrailSchema()` returns for test/prisma/checkpoint.test.ts. That test checks the two match.
 */
export const PROOF_SCHEMA: OpentrailSchema = {
  fields: { region: { type: "string" }, reviewedAt: { type: "date" } },
  tables: {
    proof_checkpoint: {
      primaryKey: "id",
      fields: {
        id: { type: "string", required: true },
        seq: { type: "number", required: true },
        afterId: { type: "string" },
        toId: { type: "string", required: true },
        count: { type: "number", required: true },
        root: { type: "string", required: true },
        digests: { type: "json", required: true },
        previousHash: { type: "string" },
        hash: { type: "string", required: true },
        signature: { type: "string", required: true },
        version: { type: "number", required: true },
        createdAt: { type: "date", required: true },
      },
    },
  },
};

/**
 * The checkpoint, retention record, legal hold and personal data key tables for the retention
 * tests: what `opentrailSchema()` returns for test/prisma/retention.test.ts. That test checks the two match.
 */
export const KEPT_SCHEMA: OpentrailSchema = {
  fields: {},
  tables: {
    kept_checkpoint: PROOF_SCHEMA.tables.proof_checkpoint as OpentrailSchema["tables"][string],
    kept_hold: {
      primaryKey: "id",
      fields: {
        id: { type: "string", required: true },
        reason: { type: "string", required: true },
        organizationId: { type: "string" },
        actorId: { type: "string" },
        targetType: { type: "string" },
        targetId: { type: "string" },
        fromDate: { type: "date" },
        toDate: { type: "date" },
        createdAt: { type: "date", required: true },
        createdBy: { type: "string" },
        releasedAt: { type: "date" },
        releasedBy: { type: "string" },
        releaseReason: { type: "string" },
      },
    },
    kept_retention: {
      primaryKey: "id",
      fields: {
        id: { type: "string", required: true },
        seq: { type: "number", required: true },
        run: { type: "number", required: true },
        checkpointHash: { type: "string", required: true },
        kept: { type: "json", required: true },
        removed: { type: "number", required: true },
        hash: { type: "string", required: true },
        signature: { type: "string", required: true },
        version: { type: "number", required: true },
        createdAt: { type: "date", required: true },
      },
    },
    kept_subject_key: {
      primaryKey: "id",
      fields: {
        id: { type: "string", required: true },
        key: { type: "string" },
        createdAt: { type: "date", required: true },
        erasedAt: { type: "date" },
      },
    },
  },
};
