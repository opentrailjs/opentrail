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

/** The event table's own fields, as schema.ts lists them. */
const OWN_FIELDS = [
  "id",
  "occurredAt",
  "action",
  "outcome",
  "actorType",
  "actorId",
  "actorName",
  "onBehalfOf",
  "targetType",
  "targetId",
  "targetName",
  "organizationId",
  "traceId",
  "idempotencyKey",
  "changes",
  "context",
  "metadata",
  "schemaVersion",
];

/**
 * The adapter's `fields` for the renamed tests: RENAMED_EVENT_FIELDS in
 * test/core/column-checks.ts. test/prisma/columns.test.ts checks the two match.
 */
export const RENAMED_FIELDS: Record<string, string> = {
  ...Object.fromEntries(OWN_FIELDS.map((f) => [f, `e_${f.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`])),
  region: "e_area",
};

/** What `opentrailSchema(renamedOptions("pr").options)` returns. test/prisma/columns.test.ts checks the two match. */
export const RENAMED_SCHEMA: OpentrailSchema = {
  fields: {
    region: {
      type: "string",
      required: true,
      index: true,
    },
    reviewedAt: {
      type: "date",
      columnName: "checked_on",
    },
  },
  tables: {
    pr_note: {
      primaryKey: "noteId",
      fields: {
        noteId: {
          type: "string",
          columnName: "nid",
        },
        body: {
          type: "string",
          columnName: "txt",
        },
        at: {
          type: "date",
          index: true,
        },
      },
    },
    pr_delivery: {
      primaryKey: "sinkId",
      fields: {
        sinkId: {
          type: "string",
          required: true,
          columnName: "sink",
        },
        position: {
          type: "string",
          columnName: "sent_up_to",
        },
        recent: {
          type: "json",
          required: true,
        },
        failedBatch: {
          type: "json",
        },
        attempts: {
          type: "number",
          required: true,
        },
        nextAttemptAt: {
          type: "date",
          columnName: "retry_at",
        },
        lastError: {
          type: "string",
        },
        updatedAt: {
          type: "date",
          required: true,
        },
        leaseToken: {
          type: "string",
          columnName: "lease",
        },
        leaseUntil: {
          type: "date",
        },
      },
    },
    pr_dead_letter: {
      primaryKey: "id",
      fields: {
        id: {
          type: "string",
          required: true,
          columnName: "letter_id",
        },
        sinkId: {
          type: "string",
          required: true,
        },
        eventId: {
          type: "string",
          required: true,
          columnName: "event",
        },
        error: {
          type: "string",
          required: true,
        },
        skippedAt: {
          type: "date",
          required: true,
          columnName: "skipped",
        },
        resentAt: {
          type: "date",
        },
      },
    },
    pr_checkpoint: {
      primaryKey: "id",
      fields: {
        id: {
          type: "string",
          required: true,
          columnName: "checkpoint_id",
        },
        seq: {
          type: "number",
          required: true,
        },
        afterId: {
          type: "string",
          columnName: "after_event",
        },
        toId: {
          type: "string",
          required: true,
          columnName: "last_event",
        },
        count: {
          type: "number",
          required: true,
        },
        root: {
          type: "string",
          required: true,
        },
        digests: {
          type: "json",
          required: true,
        },
        previousHash: {
          type: "string",
        },
        hash: {
          type: "string",
          required: true,
        },
        signature: {
          type: "string",
          required: true,
        },
        version: {
          type: "number",
          required: true,
        },
        createdAt: {
          type: "date",
          required: true,
          columnName: "made_at",
        },
      },
    },
    pr_hold: {
      primaryKey: "id",
      fields: {
        id: {
          type: "string",
          required: true,
          columnName: "hold_id",
        },
        reason: {
          type: "string",
          required: true,
        },
        organizationId: {
          type: "string",
        },
        actorId: {
          type: "string",
        },
        targetType: {
          type: "string",
        },
        targetId: {
          type: "string",
          columnName: "target",
        },
        fromDate: {
          type: "date",
        },
        toDate: {
          type: "date",
        },
        createdAt: {
          type: "date",
          required: true,
          columnName: "held_at",
        },
        createdBy: {
          type: "string",
        },
        releasedAt: {
          type: "date",
        },
        releasedBy: {
          type: "string",
        },
        releaseReason: {
          type: "string",
        },
      },
    },
    pr_retention: {
      primaryKey: "id",
      fields: {
        id: {
          type: "string",
          required: true,
          columnName: "record_id",
        },
        seq: {
          type: "number",
          required: true,
        },
        run: {
          type: "number",
          required: true,
        },
        checkpointHash: {
          type: "string",
          required: true,
        },
        kept: {
          type: "json",
          required: true,
        },
        removed: {
          type: "number",
          required: true,
          columnName: "removed_count",
        },
        hash: {
          type: "string",
          required: true,
        },
        signature: {
          type: "string",
          required: true,
        },
        version: {
          type: "number",
          required: true,
        },
        createdAt: {
          type: "date",
          required: true,
          columnName: "pruned_at",
        },
      },
    },
    pr_subject_key: {
      primaryKey: "id",
      fields: {
        id: {
          type: "string",
          required: true,
          columnName: "subject",
        },
        key: {
          type: "string",
          columnName: "wrapped_key",
        },
        createdAt: {
          type: "date",
          required: true,
        },
        erasedAt: {
          type: "date",
        },
      },
    },
    pr_rate_limit: {
      primaryKey: "key",
      fields: {
        key: {
          type: "string",
          required: true,
          columnName: "client",
        },
        count: {
          type: "number",
          required: true,
          columnName: "hits",
        },
        resetAt: {
          type: "date",
          required: true,
          columnName: "resets",
        },
        token: {
          type: "string",
        },
      },
    },
  },
};

/** `adapterTestSchema` from the shared adapter suite. test/prisma/adapter.test.ts checks the two match. */
export const ADAPTER_TEST_SCHEMA: OpentrailSchema = {
  fields: {
    region: {
      type: "string",
      index: true,
    },
    score: {
      type: "number",
    },
    flagged: {
      type: "boolean",
    },
    reviewedAt: {
      type: "date",
    },
    review: {
      type: "json",
    },
  },
  tables: {
    adapter_test_row: {
      primaryKey: "key",
      fields: {
        key: {
          type: "string",
          required: true,
        },
        label: {
          type: "string",
        },
        count: {
          type: "number",
        },
        active: {
          type: "boolean",
        },
        at: {
          type: "date",
        },
        data: {
          type: "json",
        },
        token: {
          type: "string",
        },
      },
    },
  },
};
